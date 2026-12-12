import fs from "node:fs";
import path from "node:path";

// Test-server preload only. A file holds the fake operation whose input text it contains.
function matchesFile(file, text) {
  try { return fs.readFileSync(file, "utf8") === text; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

async function holdMatchingCall(file, text) {
  if (!matchesFile(file, text)) return;
  await new Promise(resolve => {
    const changed = () => {
      if (!fs.existsSync(file)) { clearInterval(timer); resolve(); }
    };
    // Deletion before watchFile's first stat can produce no notification.
    const timer = setInterval(changed, 25);
    timer.unref();
    changed();
  });
}

const directory = process.env.E2E_SERVER_CLOCK ? path.dirname(process.env.E2E_SERVER_CLOCK) : null;
if (directory) {
  globalThis.__tomolaFakeBeforeNushiAnswer = text => holdMatchingCall(path.join(directory, "fake-nushi-answer-hold"), text);
  globalThis.__tomolaFakeBeforeTranslate = async request => {
    if (!request.chat && !request.village && !request.invitationNote && request.field === "body") {
      const failure = path.join(directory, "fake-body-translation-failure");
      if (matchesFile(failure, request.text)) throw new Error("Fake translation failure");
    }
    const name = request.invitationNote ? "fake-invitation-note-hold" : request.chat ? "fake-chat-translation-hold" : request.village ? "fake-village-translation-hold" : request.field === "body" ? "fake-body-translation-hold" : null;
    if (name) await holdMatchingCall(path.join(directory, name), request.text);
  };
}
