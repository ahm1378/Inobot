import React,{useEffect,useRef,useState} from 'react'
import {Box,FileUp,LockKeyhole,Minus,Plus,RotateCcw} from 'lucide-react'
import {parseMesh,maxBytes} from './mesh.mjs'
import './model-view.css'

const vertexShader = `
  attribute vec3 point, normal;
  uniform mat3 rotation;
  uniform vec2 scale;
  varying mediump vec3 color;
  void main() {
    vec3 p = rotation * point;
    vec3 n = rotation * normal;
    if (n.z < 0.0) n = -n;
    float key = max(0.0, dot(n, normalize(vec3(-0.5, 0.8, 0.7))));
    float rim = pow(1.0 - n.z, 3.0);
    float shine = pow(max(0.0, dot(n, normalize(vec3(-0.25, 0.4, 1.0)))), 18.0);
    color = vec3(0.28, 0.29, 0.52) + vec3(0.49, 0.48, 0.43) * key
          + vec3(0.25, 0.40, 0.45) * rim + vec3(0.21) * shine;
    gl_Position = vec4(p.xy * scale, -p.z * 0.85, 1.0);
  }`
const fragmentShader = `
  precision mediump float;
  varying mediump vec3 color;
  void main() { gl_FragColor = vec4(color, 1.0); }`

function renderer(canvas,mesh) {
  const gl=canvas.getContext('webgl',{antialias:true,alpha:true,depth:true})
  if (!gl) throw Error()
  const program=gl.createProgram(), buffer=gl.createBuffer()
  const dispose=()=>{
    gl.useProgram(null)
    gl.bindBuffer(gl.ARRAY_BUFFER,null)
    gl.deleteBuffer(buffer)
    gl.deleteProgram(program)
  }
  try {
    for (const [type,source] of [[gl.VERTEX_SHADER,vertexShader],[gl.FRAGMENT_SHADER,fragmentShader]]) {
      const shader=gl.createShader(type)
      gl.shaderSource(shader,source)
      gl.compileShader(shader)
      gl.attachShader(program,shader)
      gl.deleteShader(shader)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error()
    gl.useProgram(program)
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
    gl.bufferData(gl.ARRAY_BUFFER,mesh.vertices,gl.STATIC_DRAW)
    for (const [name,offset] of [['point',0],['normal',12]]) {
      const attr=gl.getAttribLocation(program,name)
      gl.vertexAttribPointer(attr,3,gl.FLOAT,false,24,offset)
      gl.enableVertexAttribArray(attr)
    }
    gl.enable(gl.DEPTH_TEST)
    const rotation=gl.getUniformLocation(program,'rotation'),scale=gl.getUniformLocation(program,'scale')
    function draw(matrix,zoom) {
      const dpr=Math.min(devicePixelRatio || 1,2)
      const width=Math.max(1,Math.round(canvas.clientWidth*dpr)), height=Math.max(1,Math.round(canvas.clientHeight*dpr))
      if (canvas.width!==width || canvas.height!==height) {
        canvas.width=width
        canvas.height=height
      }
      const size=Math.min(width,height)*0.88*zoom
      gl.viewport(0,0,width,height)
      gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT)
      gl.uniform2f(scale,size/width,size/height)
      gl.uniformMatrix3fv(rotation,false,matrix)
      gl.drawArrays(gl.TRIANGLES,0,mesh.triangles*3)
    }
    return {draw,dispose}
  } catch (e) { dispose();throw e }
}

const initial={yaw:-0.57,pitch:0.39,zoom:1}
function matrixFor({yaw,pitch}) {
  const a=Math.cos(yaw),b=Math.sin(yaw),c=Math.cos(pitch),d=Math.sin(pitch)
  return [a,b*d,-b*c, 0,c,d, b,-a*d,a*c]
}
function Axis({matrix}) {
  const axes=['X','Y','Z'].map((name,i)=>({name,x:matrix[i*3],y:-matrix[i*3+1],z:matrix[i*3+2],color:['#ff9896','#91e0bc','#9cbdff'][i]}))
  return <svg className="meshAxis" viewBox="-39 -39 78 78" aria-hidden="true">
    {axes.sort((a,b)=>a.z-b.z).map(({name,x,y,color})=><g key={name}>
      <line x2={x*22} y2={y*22} stroke={color} strokeWidth="2"/>
      <text x={x*31} y={y*31} textAnchor="middle" dominantBaseline="central" fill={color}>{name}</text>
    </g>)}
  </svg>
}

function Preview({mesh}) {
  const canvas=useRef(null), camera=useRef(initial)
  const [pose,setPose]=useState(initial)
  const [error,setError]=useState(false)
  const [revision,restart]=useState(0)
  function change(dx,dy,scale=1) {
    const {yaw,pitch,zoom}=camera.current
    camera.current={yaw:yaw+dx,pitch:pitch+dy,zoom:Math.min(8,Math.max(0.2,zoom*scale))}
    setPose(camera.current)
  }
  function reset() { camera.current=initial;setPose(initial) }
  const repaint=useRef(null)
  useEffect(()=>{
    reset()
    const el=canvas.current
    let frame, scene
    const render=()=>{
      cancelAnimationFrame(frame)
      frame=requestAnimationFrame(()=>scene?.draw(matrixFor(camera.current),camera.current.zoom))
    }
    const lost=e=>{e.preventDefault();setError(true)}
    const restored=()=>restart(x=>x+1)
    el.addEventListener('webglcontextlost',lost)
    el.addEventListener('webglcontextrestored',restored)
    try { scene=renderer(el,mesh);setError(false) } catch { setError(true) }
    const observer=new ResizeObserver(render)
    observer.observe(el)
    repaint.current=render
    render()
    const points=new Map()
    const distance=()=>{
      const [a,b]=points.values()
      return Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)
    }
    const down=e=>{
      if (e.button!==0 || points.size>=2) return
      el.focus({preventScroll:true})
      el.setPointerCapture(e.pointerId)
      points.set(e.pointerId,e)
    }
    const move=e=>{
      const previous=points.get(e.pointerId)
      if (!previous) return
      const old=points.size===2 ? distance() : null
      points.set(e.pointerId,e)
      if (old===null) change((e.clientX-previous.clientX)*0.012,(e.clientY-previous.clientY)*0.012)
      else if (old>2) change(0,0,distance()/old)
    }
    const up=e=>points.delete(e.pointerId)
    const wheel=e=>{
      e.preventDefault()
      change(0,0,Math.exp(-Math.max(-120,Math.min(120,e.deltaY*(e.deltaMode?16:1)))*0.002))
    }
    const listeners={pointerdown:down,pointermove:move,pointerup:up,pointercancel:up,lostpointercapture:up,wheel}
    for (const [type,fn] of Object.entries(listeners)) el.addEventListener(type,fn,{passive:false})
    return ()=>{
      for (const [type,fn] of Object.entries(listeners)) el.removeEventListener(type,fn)
      el.removeEventListener('webglcontextlost',lost)
      el.removeEventListener('webglcontextrestored',restored)
      observer.disconnect()
      cancelAnimationFrame(frame)
      repaint.current=null
      scene?.dispose()
    }
  },[mesh,revision])
  useEffect(()=>{repaint.current?.()},[pose])
  function key(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const moves={ArrowLeft:[-0.15,0],ArrowRight:[0.15,0],ArrowUp:[0,-0.15],ArrowDown:[0,0.15],'+':[0,0,1.2],'=':[0,0,1.2],'-':[0,0,1/1.2]}
    if (e.key==='Home' || e.key==='0') reset()
    else if (Object.hasOwn(moves,e.key)) change(...moves[e.key])
    else return
    e.preventDefault()
  }
  return <>
    <div className="meshStage">
      <canvas ref={canvas} tabIndex={0} onKeyDown={key} onDoubleClick={reset}
        aria-label="مدل سه‌بعدی. با کلیدهای جهت بچرخون، با مثبت و منفی بزرگ‌نمایی کن و با صفر به نمای اولیه برگرد."/>
      {error ? <p role="alert">برای نمایش مدل، مرورگری با پشتیبانی از WebGL لازم داری.</p> : <Axis matrix={matrixFor(pose)}/>}
    </div>
    <div className="meshTools row">
      <button type="button" onClick={reset}><RotateCcw size={16}/>نمای اولیه</button>
      <div className="row" dir="ltr">
        <button type="button" aria-label="کوچک‌نمایی" disabled={pose.zoom<=0.2} onClick={()=>change(0,0,1/1.25)}><Minus size={17}/></button>
        <output>{Math.round(pose.zoom*100)}%</output>
        <button type="button" aria-label="بزرگ‌نمایی" disabled={pose.zoom>=8} onClick={()=>change(0,0,1.25)}><Plus size={17}/></button>
      </div>
    </div>
    <p className="muted">برای چرخاندن مدل، روی اون بکش. با دو انگشت یا چرخ ماوس بزرگ‌نمایی کن.</p>
    <div className="meshStats">
      <span>{mesh.triangles.toLocaleString('fa-IR')} مثلث</span>
      <span><bdi dir="ltr">{mesh.dimensions.map(d=>Number(d.toPrecision(5))).join(' × ')} {mesh.unit || ''}</bdi>
        {!mesh.unit && <small className="muted"> (واحد نامشخص)</small>}</span>
    </div>
  </>
}

export function ModelViewer() {
  const file=useRef(null), current=useRef(null)
  const [model,setModel]=useState(null), [error,setError]=useState(''), [busy,setBusy]=useState(false)
  const [dragging,setDragging]=useState(false)
  useEffect(()=>()=>current.current?.abort(),[])
  function open(files) {
    if (!files?.length) return
    current.current?.abort()
    setBusy(false)
    if (files.length!==1) return setError('هر بار یک فایل انتخاب کن.')
    const selected=files[0]
    if (!/\.(stl|obj)$/i.test(selected.name)) return setError('فقط فایل STL یا OBJ قابل نمایش است.')
    if (selected.size>maxBytes) return setError('حجم فایل باید حداکثر ۸ مگابایت باشه.')
    const reader=new FileReader()
    current.current=reader
    setBusy(true)
    setError('')
    reader.onerror=()=>{current.current=null;setBusy(false);setError('فایل باز نشد. دوباره انتخابش کن.')}
    reader.onload=()=>{
      try { setModel({name:selected.name,mesh:parseMesh(reader.result,selected.name)}) }
      catch (e) {setError(e.message)}
      finally {current.current=null;setBusy(false)}
    }
    reader.readAsArrayBuffer(selected)
  }
  return <section className={'modelView stack'+(dragging?' meshDragging':'')}
    onDragOver={e=>{e.preventDefault();setDragging(true)}}
    onDragLeave={e=>{if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false)}}
    onDrop={e=>{e.preventDefault();setDragging(false);open(e.dataTransfer.files)}}>
    <input ref={file} type="file" accept=".stl,.obj" hidden onChange={e=>{open(e.target.files);e.target.value=''}}/>
    {model ? <>
      <div className="row"><Box size={20}/><bdi className="fill">{model.name}</bdi>
        <button type="button" onClick={()=>file.current.click()}><FileUp size={16}/>تغییر فایل</button>
      </div>
      <Preview mesh={model.mesh}/>
    </> : <button type="button" className="meshDrop" onClick={()=>file.current.click()}>
      <Box size={48} strokeWidth={1.2}/>
      <strong>فایل سه‌بعدی رو اینجا رها کن</strong>
      <small className="muted">STL یا OBJ تا ۸ مگابایت</small>
      <span><FileUp size={17}/>انتخاب فایل</span>
    </button>}
    {busy && <p role="status">دارم مدل رو آماده می‌کنم…</p>}
    {error && <p role="alert" className="danger">{error}</p>}
    <p className="meshPrivacy muted"><LockKeyhole size={15}/>این فایل فقط در مرورگر خودت باز می‌شه و برای سرور یا مدل هوش مصنوعی فرستاده نمی‌شه.</p>
  </section>
}
