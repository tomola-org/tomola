import { expect, it } from "vitest";
import { workshopExcerpt } from "~/lib/workshop-excerpt";

it("uses a selection beyond the draft prefix and never fills a blank selection from outside it", () => {
  const body = { value: "a".repeat(8100) + " end private", selectionStart: 8101, selectionEnd: 8104 };
  expect(workshopExcerpt(body).question).toBe("end");
  expect(workshopExcerpt({ ...body, selectionStart: 8100, selectionEnd: 8101 }).question).toBe("");
  expect(workshopExcerpt({ ...body, selectionEnd: 8101 }).question).toBe("a".repeat(8000));
});

it("clips a long selection at a Unicode boundary and ignores hidden Markdown offsets in visual mode", () => {
  const selection = "b".repeat(7999) + "😀";
  const body = { value: "start " + selection + " end", selectionStart: 6, selectionEnd: 6 + selection.length };
  expect(workshopExcerpt(body).question).toBe("b".repeat(7999));
  expect(workshopExcerpt(body, "end").question).toBe("end");
  expect(workshopExcerpt(body, null).question).toBe(body.value.slice(0, 8000));
});
