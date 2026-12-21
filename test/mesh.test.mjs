import test from 'node:test'
import assert from 'node:assert/strict'
import {parseMesh,maxBytes,maxTriangles} from '../web/mesh.mjs'

const obj = text=>parseMesh(Buffer.from(text),'part.OBJ')
const stl = value=>parseMesh(Buffer.from(value),'part.stl')
const vertices = 'v 0 0 0\nv 2 0 0\nv 2 1 0\nv 0 1 0\n'
const ascii = `solid part units=cm
  facet normal 0 0 -1
    outer loop
      vertex -1e2 2 3
      vertex -99 2 3
      vertex -99 4.5 3
    endloop
  endfacet
endsolid part`

test('ASCII STL keeps source dimensions, computes normals and fits all vertices',()=>{
  const mesh=stl(ascii)
  assert.deepEqual(mesh.dimensions,[1,2.5,0])
  assert.equal(mesh.triangles,1)
  assert.equal(mesh.unit,'cm')
  assert.deepEqual([...mesh.vertices.slice(3,6)],[0,0,1])
  for(let i=0;i<mesh.vertices.length;i+=6)
    assert.ok(Math.hypot(...mesh.vertices.slice(i,i+3))<=1.000001)
})
test('binary STL supports a solid prefix, little endian floats and sliced buffers',()=>{
  const data=Buffer.alloc(145).subarray(11)
  data.write('solid part UNITS=mm')
  data.writeUInt32LE(1,80)
  ;[0,0,0,4,0,0,0,5,0].forEach((value,i)=>data.writeFloatLE(value,96+i*4))
  const mesh=parseMesh(data,'model.STL')
  assert.equal(mesh.unit,'mm')
  assert.deepEqual(mesh.dimensions,[4,5,0])
  assert.equal(mesh.triangles,1)
  assert.throws(()=>stl(data.subarray(0,133)))
  data.writeFloatLE(Infinity,96)
  assert.throws(()=>stl(data))
})
test('OBJ handles positive and negative indices, slashes and quads and ignores materials',()=>{
  const mesh=obj('# Units: inches\nmtllib https://invalid.example/materials\n'+vertices+'f -4/1/1 -3//1 -2/3 -1\n')
  assert.equal(mesh.triangles,2)
  assert.equal(mesh.unit,'in')
  assert.deepEqual(mesh.dimensions,[2,1,0])
  assert.deepEqual(mesh.vertices,obj(vertices+'f 1 2 3\nf 1 3 4').vertices)
  assert.equal(obj(vertices+'f 1 2 3').unit,null)
})
test('centers coordinates before float conversion and skips zero-area triangles',()=>{
  const mesh=obj('v 1000000000 0 0\nv 1000000001 0 0\nv 1000000001 1 0\nf 1 1 1\nf 1 2 3')
  assert.equal(mesh.triangles,1)
  assert.ok(mesh.vertices[0]<0 && mesh.vertices[6]>0)
})
test('rejects invalid faces, malformed geometry, unsupported and excessive input',()=>{
  for(const face of ['','f 1 2','f 1 2 0','f -5 1 2','f 2 2 2','f 1 2 3/','f 1 2 NaN','f 1 2 3.2'])
    assert.throws(()=>obj(vertices+face))
  assert.throws(()=>obj(vertices.replace('2','1e999')+'f 1 2 3'))
  assert.throws(()=>stl(ascii.replace('endloop','')))
  assert.throws(()=>parseMesh(Buffer.from(vertices),'file.svg'))
  assert.throws(()=>parseMesh(new ArrayBuffer(maxBytes+1),'file.obj'))
  const oversized=Buffer.alloc(84+50*(maxTriangles+1))
  oversized.writeUInt32LE(maxTriangles+1,80)
  assert.throws(()=>stl(oversized))
  assert.throws(()=>obj(vertices+'f '+'1 '.repeat(257)))
})
