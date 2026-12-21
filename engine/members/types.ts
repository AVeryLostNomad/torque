export type Member = {
  label: string
  kind: 'method' | 'property' | 'field' | 'constant' | 'class' | 'module' | 'enum' | 'function'
  detail?: string
}

// Offsets inside the language worker are UTF-16, as in the TypeScript API.
// The query ends just after the dot. Prefix filtering stays in the editor.
export type MemberQuery = {
  path: string
  text: string
  offset: number
  others: { path: string; text: string }[]
}
