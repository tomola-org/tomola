export const paraglideOutputStructure = {
  serve: "locale-modules",
  build: "message-modules",
} as const;

export function getParaglideOutputStructure(command: keyof typeof paraglideOutputStructure) {
  // React Router typegen resolves the Vite configuration as a build.
  return paraglideOutputStructure[process.env.PARAGLIDE_DEVELOPMENT_OUTPUT === "1" ? "serve" : command];
}
