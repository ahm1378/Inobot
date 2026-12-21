const invalid=()=>{throw new SyntaxError('Invalid or ambiguous JSON')}

// Keep the decimal value unchanged across serialization, allowing insignificant
// zeroes and exponent notation. Compare digits without floating-point arithmetic.
function decimal(raw){
  const [mantissa,exponent]=raw.toLowerCase().split('e')
  const [whole,fraction='']=mantissa.split('.')
  const digits=(whole+fraction).replace(/^0+/,'')
  if(!digits)return '0'
  let end=digits.length
  while(digits[end-1]==='0')end--
  return digits.slice(0,end)+'e'+(Number(exponent||0)-fraction.length+digits.length-end)
}

export function exactJSON(text){
  if(typeof text!=='string'||text.length>64000)invalid()
  let parsed
  try{parsed=JSON.parse(text)}catch{invalid()}
  // The native parser handles the grammar. Inspect the original tokens too:
  // JSON.parse alone silently overwrites duplicate keys and rounds numbers.
  const stack=[]
  const tokens=/("(?:[^"\\]|\\.)*")([ \r\n\t]*:)?|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g
  for(const [token,string,key] of text.matchAll(tokens)){
    if(string){
      const value=JSON.parse(string)
      if(!value.isWellFormed())invalid()
      if(key){
        const keys=stack.at(-1)
        if(keys.has(value))invalid()
        keys.add(value)
      }
    }else if(token==='{'||token==='['){
      if(stack.length>=24)invalid()
      stack.push(token==='{'?new Set():null)
    }else if(token==='}'||token===']')stack.pop()
    else{
      const n=Number(token)
      if(!Number.isFinite(n)||(Number.isInteger(n)&&!Number.isSafeInteger(n))||
         decimal(token.replace(/^-/,''))!==decimal(String(Math.abs(n))))invalid()
    }
  }
  return parsed
}
