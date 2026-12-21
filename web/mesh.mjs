// Geometry only. Nothing here resolves paths, loads resources or interprets
// material names, embedded commands, textures or user-provided shader code.
export const maxBytes = 8 * 1024 * 1024
export const maxTriangles = 100000
const maxVertices = 200000
const invalid = () => { throw new Error('هندسهٔ فایل ناقص یا نامعتبره.') }
const limit = () => { throw new Error('فایل برای پیش‌نمایش زیادی بزرگ یا پیچیده است. نسخهٔ سبک‌تری انتخاب کن.') }

function units(header) {
  const hint = header.match(/\bunits?\s*(?:[:=]\s*|\s+)(mm|cm|m|in|ft|millimet(?:er|re)s?|centimet(?:er|re)s?|met(?:er|re)s?|inch(?:es)?|feet|foot)\b/i)?.[1]?.toLowerCase()
  if (!hint) return null
  if (hint.startsWith('milli')) return 'mm'
  if (hint.startsWith('centi')) return 'cm'
  if (hint.startsWith('met')) return 'm'
  if (hint.startsWith('in')) return 'in'
  if (hint.startsWith('f')) return 'ft'
  return hint
}

function number(word) {
  if (!word || word.length > 48 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(word)) invalid()
  return Number(word)
}

function* lines(bytes) {
  const source = new TextDecoder().decode(bytes)
  if (source.includes('\0')) invalid()
  let count = 0
  for (const [line] of source.matchAll(/[^\r\n]+/g)) {
    if (++count > 750000 || line.length > 8192) limit()
    const content = line.split('#',1)[0].trim()
    if (content) yield content.split(/\s+/)
  }
}

function obj(bytes, add) {
  const vertices = []
  for (const [tag,...args] of lines(bytes)) {
    if (tag === 'v') {
      if (vertices.length >= maxVertices) limit()
      if (args.length < 3) invalid()
      vertices.push(args.slice(0,3).map(number))
    } else if (tag === 'f') {
      if (args.length < 3) invalid()
      if (args.length > 256) limit()
      const face = args.map(token=>{
        if (!/^-?\d+(?:\/-?\d+|\/(?:-?\d+)?\/-?\d+)?$/.test(token)) invalid()
        const index = Number(token.split('/',1)[0])
        const v = vertices[index < 0 ? vertices.length + index : index - 1]
        if (!v) invalid()
        return v
      })
      // Fan triangulation is exact for convex polygons.
      for (let i=2;i<face.length;i++) add(face[0],face[i-1],face[i])
    }
  }
}

function asciiStl(bytes, add) {
  const loop = []
  let state = 'solid'
  for (const [head,...rest] of lines(bytes)) {
    const tag = head.toLowerCase()
    if (tag === 'solid' && (state === 'solid' || state === 'done')) state = 'facet'
    else if (tag === 'facet' && state === 'facet') state = 'outer'
    else if (tag === 'outer' && state === 'outer' && rest[0]?.toLowerCase() === 'loop') state = 'vertex'
    else if (tag === 'vertex' && state === 'vertex' && rest.length === 3) {
      loop.push(rest.map(number))
      if (loop.length === 3) state = 'endloop'
    } else if (tag === 'endloop' && state === 'endloop') state = 'endfacet'
    else if (tag === 'endfacet' && state === 'endfacet') {
      add(...loop)
      loop.length = 0
      state = 'facet'
    } else if (tag === 'endsolid' && state === 'facet') state = 'done'
    else invalid()
  }
  if (state !== 'done') invalid()
}

function binaryStl(view, count, add) {
  if (count > maxTriangles) limit()
  const point = offset=>[0,4,8].map(i=>view.getFloat32(offset+i,true))
  for (let i=0,offset=96;i<count;i++,offset+=50)
    add(point(offset),point(offset+12),point(offset+24))
}

export function parseMesh(data, filename) {
  const format = filename?.split('.').pop().toUpperCase()
  if (!['OBJ','STL'].includes(format)) throw new Error('فقط فایل STL یا OBJ قابل نمایش است.')
  if (!data?.byteLength) invalid()
  if (data.byteLength > maxBytes) limit()
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  const count = bytes.length >= 84 ? view.getUint32(80,true) : 0
  // A binary STL header is free-form and can itself start with "solid".
  const binary = format === 'STL' && 84+count*50 === bytes.length
  const head = new TextDecoder().decode(bytes.subarray(0,binary?80:2048))
  const unit = units(binary ? head : head.split(/[\r\n]/).filter(s=>/^\s*(?:#|solid\b)/i.test(s)).join(' '))
  const points = []
  const min = [Infinity,Infinity,Infinity], max = [-Infinity,-Infinity,-Infinity]
  let faces = 0
  function add(a,b,c) {
    if (++faces > maxTriangles) limit()
    for (const point of [a,b,c]) {
      if (point.some(x=>!Number.isFinite(x) || Math.abs(x) > 1e18)) invalid()
    }
    const u = b.map((x,i)=>x-a[i]), v = c.map((x,i)=>x-a[i])
    const normal = [u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]]
    const length = Math.hypot(...normal)
    if (!length) return
    const n = normal.map(x=>x/length)
    for (const point of [a,b,c]) {
      for (let i=0;i<3;i++) {
        min[i] = Math.min(min[i],point[i])
        max[i] = Math.max(max[i],point[i])
      }
      points.push(...point,...n)
    }
  }
  if (format === 'OBJ') obj(bytes,add)
  else if (binary) binaryStl(view,count,add)
  else asciiStl(bytes,add)
  if (!points.length) invalid()

  // Center before converting to float32 so distant model origins don't erase
  // fine details. Fitting the bounding sphere keeps every rotation in frame.
  const dimensions = max.map((x,i)=>x-min[i])
  const center = min.map((x,i)=>x+dimensions[i]/2)
  let radius = 0
  for (let i=0;i<points.length;i+=6) {
    for (let k=0;k<3;k++) points[i+k] -= center[k]
    radius = Math.max(radius,Math.hypot(points[i],points[i+1],points[i+2]))
  }
  if (!radius) invalid()
  for (let i=0;i<points.length;i+=6) for (let k=0;k<3;k++) points[i+k] /= radius
  return {format,unit,dimensions,triangles:points.length/18,vertices:new Float32Array(points)}
}
