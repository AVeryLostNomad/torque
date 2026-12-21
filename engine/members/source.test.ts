import { expect, test } from 'bun:test'
import { sourceMembers } from './source.ts'

function members(path: string, marked: string, others: Record<string, string> = {}) {
  const offset = marked.indexOf('|')
  const result = sourceMembers({ path, text: marked.replace('|', ''), offset,
    others: Object.entries(others).map(([path, text]) => ({ path, text })) })
  return result.map(m => `${m.label}:${m.kind}`).sort()
}

test('matches the complete receiver, merges calls, and ignores the edited suffix', () => {
  const code = `"𠀀"; camera.position.x; camera.lookAt; camera?.lookAt(1)
    scene.camera.zoom(); otherCamera.bad; fetch().camera.bad; camera?.|lo
    camera.near; camera.position.y;`
  expect(members('app.tsx', code, {
    'editor.js': 'camera.focus(); camera.near', 'camera.py': 'camera.unrelated()',
  })).toEqual(['focus:method', 'lookAt:method', 'near:property', 'position:property'])
  expect(members('app.ts', code.replace('?.|lo', '.position.|'))).toEqual(['x:property', 'y:property'])
})

test('comments, quoted examples and incomplete literals are not code', () => {
  expect(members('a.js', `// camera.call()
    /* camera.field */ const r = /camera.regex/; 'camera.foo'; \`camera.bar\`; camera.|`)).toEqual([])
  expect(members('a.py', `camera.real; # camera.fake
    """example
    camera.nope()
    """
    camera.|`)).toEqual(['real:property'])
  for (const tail of ['// camera.|', '/* camera.|', '"camera.|', 'camera..|', 'camera.|.', '1.|', '...|']) {
    expect(members('a.js', `camera.real; ${tail}`)).toEqual([])
  }
})

test('Python instances share only the declared class members, including in unsaved buffers', () => {
  const classes = `class Camera:
    width: int
    def __init__(self):
        self.position = 0
    def move(self, x):
        local = x
        self.position += local
class Light:
    def shine(self):
        self.color = 'red'`
  const expected = ['__init__:method', 'move:method', 'position:field', 'width:field']
  expect(members('main.py', 'camera = Camera()\ncamera.|', { 'objects.py': classes })).toEqual(expected)
  expect(members('objects.py', classes.replace('local = x', 'self.|'))).toEqual(expected)
})

test('brace declarations omit constructors, method parameters, locals and other types', () => {
  expect(members('main.rs', `struct Camera { pub position: Vec3 }
    impl Camera { fn new() -> Self { todo!() } fn zoom(&mut self, by: f32) {} }
    let mut camera = Camera::new(); camera.|`)).toEqual(['position:field', 'zoom:method'])
  expect(members('main.go', `type Camera struct { X, Y int; Name string }
    func (c *Camera) Move(n int) {}
    func (l Light) Shine() {}
    camera := &Camera{}; camera.|`)).toEqual(['Move:method', 'Name:field', 'X:field', 'Y:field'])
  expect(members('a.java', `class Camera { Camera() {} int width = init(); void zoom(int n) { int local; } }
    Camera camera; camera.|`)).toEqual(['width:field', 'zoom:method'])
  expect(members('a.cs', `class Camera { public int Width { get; set; } public void Zoom() {} }
    var camera = new Camera(); camera.|`)).toEqual(['Width:property', 'Zoom:method'])
})
