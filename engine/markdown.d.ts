// Bun imports a file as its text when asked to: `with { type: 'text' }`.
declare module '*.md' {
  const text: string
  export default text
}
