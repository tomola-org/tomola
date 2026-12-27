import { directiveFromMarkdown } from "mdast-util-directive";
import { directive } from "micromark-extension-directive";
import type { Processor } from "unified";

export type DetailsIssueReason = "name" | "unclosed" | "attributes" | "depth" | "summary_footnote";

type Position = { start: { offset?: number; line: number; column?: number }; end: { offset?: number } };

export type MarkdownNode = {
  type: string;
  name?: string;
  value?: string;
  url?: string;
  title?: string | null;
  alt?: string | null;
  label?: string | null;
  identifier?: string;
  attributes?: Record<string, unknown> | null;
  children?: MarkdownNode[];
  position?: Position;
  data?: {
    detailsSource?: string;
    detailsIssue?: DetailsIssueReason;
    detailsOpen?: boolean;
    directiveLabel?: boolean;
    position?: { opening: Position; closing?: Position };
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
};

// The only accepted attribute: `:::details[Summary]{open}` starts expanded.
const OPEN_ATTRIBUTE = /\{open\}[ \t]*$/;

// Select the container at the tokenizer boundary. Registering text/leaf
// directives and undoing them later would lose literal colons and brackets.
export function registerMarkdownDetails(processor: Processor) {
  const flow = directive().flow?.[58];
  const containers = (Array.isArray(flow) ? flow : [flow]).filter((construct): construct is NonNullable<typeof construct> => construct !== undefined && construct.concrete === true);
  if (containers.length !== 1) throw new Error("Expected one concrete directive container");
  const data = processor.data();
  (data.micromarkExtensions ??= []).push({ flow: { 58: containers } });
  (data.fromMarkdownExtensions ??= []).push(directiveFromMarkdown({ verbose: true }));
  // Run at parse time, including for consumers that inspect parse() directly.
  // Source offsets retain the actual characters, including list indentation.
  const parse = processor.parser!;
  processor.parser = (source, file) => {
    const parsed = parse(source, file);
    const tree = parsed as unknown as MarkdownNode;
    const walk = (parent: MarkdownNode, depth: number) => {
      parent.children = parent.children?.map(node => {
        if (node.type === "containerDirective") {
          const raw = source.slice(node.position!.start.offset, node.position!.end.offset);
          const opening = node.data?.position ? source.slice(node.data.position.opening.start.offset, node.data.position.opening.end.offset) : "";
          // Compare the source as well: `{#id open}` and `{open="x"}` are not the bare form.
          const open = OPEN_ATTRIBUTE.test(opening) && Object.keys(node.attributes ?? {}).join() === "open";
          const reason: DetailsIssueReason | undefined = node.name !== "details" ? "name"
            : !node.data?.position?.closing ? "unclosed"
              : !open && (Object.keys(node.attributes ?? {}).length > 0 || /\}\s*$/.test(opening)) ? "attributes"
                : depth >= 2 ? "depth" : undefined;
          node.data = { ...node.data, detailsSource: raw, detailsIssue: reason, detailsOpen: open && !reason };
          if (reason) {
            // Retain the source wrapper for rich editing, but render only the
            // delimiters literally and keep the parsed body blocks intact.
            const literal = (position: Position): MarkdownNode => ({ type: "paragraph", position, children: [{ type: "text", value: source.slice(position.start.offset, position.end.offset), position }] });
            const { opening, closing } = node.data.position!;
            node.children = [literal(opening), ...(node.children ?? []).filter(child => !child.data?.directiveLabel), ...(closing ? [literal(closing)] : [])];
          } else {
            const inspectLabel = (child: MarkdownNode) => {
              if (child.type === "footnoteReference") child.data = { ...child.data, detailsIssue: "summary_footnote" };
              child.children?.forEach(inspectLabel);
            };
            node.children?.filter(child => child.data?.directiveLabel).forEach(inspectLabel);
          }
          walk(node, depth + 1);
        } else if ("children" in node) walk(node, depth);
        return node;
      });
    };
    walk(tree, 0);
    return parsed;
  };
  // The editor keeps each directive as an opaque block, so serialization must
  // return its original source rather than regenerate delimiters or whitespace.
  (data.toMarkdownExtensions ??= []).push({ handlers: {
    containerDirective(node) { return (node as unknown as MarkdownNode).data?.detailsSource ?? ""; },
  } });
}

type FlowBlock = { kind: string; paragraphs: number };

// Only lists and quotations containing details need their own boundaries.
// Definitions render elsewhere and do not interrupt the surrounding prose.
function detailsShape(tree: MarkdownNode): FlowBlock[] {
  const containers = new Set<MarkdownNode>();
  const mark = (node: MarkdownNode) => {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "table" || node.type === "footnoteDefinition") return;
    if (node.type === "containerDirective" && !node.data?.detailsIssue) containers.add(node);
    for (const child of node.children ?? []) {
      mark(child);
      if (containers.has(child)) containers.add(node);
    }
  };
  mark(tree);
  if (!containers.size) return [];

  const blocks: FlowBlock[] = [];
  const emit = (kind: string) => blocks.push({ kind, paragraphs: 0 });
  const walk = (node: MarkdownNode) => {
    if (node.data?.directiveLabel) return;
    switch (node.type) {
      case "paragraph":
        if (blocks.at(-1)?.kind !== "prose") emit("prose");
        blocks.at(-1)!.paragraphs++;
        break;
      case "root":
        node.children?.forEach(walk);
        break;
      case "containerDirective":
        if (!node.data?.detailsIssue) emit("open");
        node.children?.forEach(walk);
        if (!node.data?.detailsIssue) emit("close");
        break;
      case "list": case "listItem": case "blockquote":
        if (containers.has(node)) emit(node.type);
        node.children?.forEach(walk);
        if (containers.has(node)) emit("/" + node.type);
        break;
      case "table": case "tableRow":
        emit(node.type);
        node.children?.forEach(walk);
        break;
      case "heading": case "tableCell": case "code": case "math": case "thematicBreak": case "html":
        emit(node.type);
        break;
    }
  };
  walk(tree);
  return blocks;
}

// Whether each container starts expanded, in document order.
export function sameDetailsOpen(source: unknown, translated: unknown): boolean {
  const states = (node: MarkdownNode): boolean[] => [
    ...(node.type === "containerDirective" && !node.data?.detailsIssue ? [!!node.data?.detailsOpen] : []),
    ...(node.children ?? []).flatMap(states),
  ];
  return states(source as MarkdownNode).join() === states(translated as MarkdownNode).join();
}

const flowMarkers = new Set(["open", "close", "list", "/list", "listItem", "/listItem", "blockquote", "/blockquote"]);

export function sameDetailsBoundaries(source: unknown, translated: unknown): boolean {
  const a = detailsShape(source as MarkdownNode), b = detailsShape(translated as MarkdownNode);
  if (a.length !== b.length || a.some((block, i) => block.kind !== b[i].kind)) return false;
  // Opposite changes in adjacent runs suggest a move, even across several
  // delimiters. An unrelated split and merge can look like a move, and changes
  // that cancel out can hide one. Folds inside footnote definitions are ignored.
  let previousDelta = 0;
  for (const [i, block] of a.entries()) {
    if (flowMarkers.has(block.kind)) continue;
    const delta = b[i].paragraphs - block.paragraphs;
    if (delta * previousDelta < 0) return false;
    previousDelta = delta;
  }
  return true;
}
