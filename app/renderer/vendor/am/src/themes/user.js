// Crew Deck: user theme files live on disk next to the CLI. The app only ever
// renders with the built-in themes, so this replaces the node:fs loader with
// one that finds none.
export function readThemeFile(file) {
  return { name: String(file), theme: null, errors: ['user theme files are not supported here'] };
}
export function readUserThemes() {
  return { themes: [], broken: new Map() };
}
