import { AI_QUESTION_LIMITS, clipQuestionText } from "./ai-questions";

// A visual editor keeps its Markdown in a hidden textarea. Its offsets do
// not correspond to the visible text, so use only the visible selection there.
export function workshopExcerpt(body: Pick<HTMLTextAreaElement, "value" | "selectionStart" | "selectionEnd">, visualSelection?: string | null) {
  const { value, selectionStart, selectionEnd } = body;
  const selection = visualSelection === undefined
    ? selectionStart < selectionEnd ? value.slice(selectionStart, selectionEnd) : null
    : visualSelection;
  return {
    selected: selection !== null,
    question: clipQuestionText((selection ?? value).trim(), AI_QUESTION_LIMITS.workshopChars),
  };
}
