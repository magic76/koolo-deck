// Vite `?raw` imports (e.g. `import md from '../../docs/HELPER-SYSTEM.md?raw'`)
// resolve to the file's text at build time. Declared here because tsconfig
// pins `types` to ["chrome","svelte"], so vite/client's ambient wildcard
// declaration isn't pulled in automatically.
declare module '*?raw' {
  const content: string;
  export default content;
}
