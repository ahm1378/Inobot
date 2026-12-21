import {reject,validText} from './protocol.mjs'

const pointer=['x','y']
const fields={click:pointer,doubleClick:pointer,move:pointer,drag:[...pointer,'endX','endY'],scroll:[...pointer,'delta'],text:['text'],key:['key','modifiers'],observe:[],focus:['app']}
export const validMacAppName=name=>typeof name==='string'&&name.length<=80&&name.trim()===name&&
  !name.includes('..')&&/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+-]{0,79}$/u.test(name)
export const keyboard=['enter','return','tab','escape','space','delete','backspace','forwardDelete','left','right','up','down','home','end','pageUp','pageDown']
export const modifiers=['command','option','shift','control']
export function screenAction(input,{observe=false,focus=false}={}){
  const invalid=()=>reject('این حرکت معتبر نیست.')
  if(!input||typeof input!=='object'||Array.isArray(input)||typeof input.kind!=='string'||!Object.hasOwn(fields,input.kind))invalid()
  const keys=fields[input.kind]
  if(input.kind==='observe'&&!observe)invalid()
  if(input.kind==='focus'&&focus!==true)invalid()
  if(Object.keys(input).some(k=>k!=='kind'&&!keys.includes(k)))invalid()
  for(const field of keys){
    const value=input[field]
    if(field==='app'){
      if(!validMacAppName(value))invalid()
    }else if(field==='text'){
      if(!validText(value,500)||!value.isWellFormed()||/[\r\n\t]/.test(value)) invalid()
    }else if(field==='key'){
      if(typeof value!=='string'||(!keyboard.includes(value)&&!/^[a-zA-Z0-9]$/.test(value))) invalid()
    }else if(field==='modifiers'){
      if(value!==undefined&&(!Array.isArray(value)||value.length>4||new Set(value).size!==value.length||value.some(v=>!modifiers.includes(v))))invalid()
    }else if(field==='delta'){
      if(!Number.isInteger(value)||!value||Math.abs(value)>1200)invalid()
    }else if(!Number.isFinite(value)||value<0||value>1)invalid()
  }
  return input
}
