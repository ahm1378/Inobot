// Separate process with no app configuration, filesystem writes or network input.
import {getDocument} from 'pdfjs-dist/legacy/build/pdf.mjs'

// Some PDF producers store connected Arabic-script text as individual glyphs
// progressing from left to right. PDF.js has already reordered each item's
// own characters. Reverse only runs of fragments, never the strings inside
// them, and keep explicit spaces. Preserve the usual extraction for full words.
function rowText(items){
  const output=[]
  let run=[],singles=0,shaped=false
  function flush(){
    if(!run.length)return
    if(shaped&&singles>=2){
      // Digits, including separate PDF glyphs for one year, read left-to-right.
      const pieces=[]
      let number=''
      for(const {str} of run){
        if(/^[\p{Nd}٫٬]+$/u.test(str)){number+=str;continue}
        if(number){pieces.push(number);number=''}
        pieces.push(str)
      }
      if(number)pieces.push(number)
      output.push(pieces.reverse().join('').normalize('NFKC'))
    }
    else for(const item of run)output.push(item.str)
    run=[]
    singles=0
    shaped=false
  }
  for(const item of items){
    const {dir,str,transform:t}=item
    const arabic=dir==='rtl'&&/\p{Script=Arabic}/u.test(str)
    if(!str||!t||t[1]||t[2]||(!arabic&&!/^[ ،؛؟.!\p{Nd}٫٬]+$/u.test(str))){
      flush()
      output.push(str)
      continue
    }
    const prev=run.at(-1)
    if(prev&&(t[4]<prev.transform[4]||Math.abs(t[5]-prev.transform[5])>0.75||
      t[4]-prev.transform[4]-prev.width>Math.max(1,item.height)))flush()
    run.push(item)
    if(arabic&&str.length===1)singles++
    if(arabic&&/[\ufb50-\ufdff\ufe70-\ufefc]/u.test(str))shaped=true
    if(item.hasEOL)flush()
  }
  flush()
  return output.join(' ').replace(/\s+/g,' ').slice(0,20000)
}

// Do not flatten a grade table into one line. Keep PDF.js line breaks and
// respect baseline changes even when a generator emits each cell separately.
function pageText(items){
  const lines=[]
  let row=[],y
  const flush=()=>{if(row.length)lines.push(rowText(row).trim());row=[];y=undefined}
  for(const item of items){
    const t=item.transform
    if(t&&item.str&&!t[1]&&!t[2]){
      if(y!==undefined&&Math.abs(t[5]-y)>Math.max(2,item.height*.55))flush()
      y??=t[5]
    }
    row.push(item)
    if(item.hasEOL)flush()
  }
  flush()
  return lines.filter(Boolean).join('\n').slice(0,20000)
}

const chunks=[]
for await(const chunk of process.stdin)chunks.push(chunk)
const pdf=await getDocument({data:new Uint8Array(Buffer.concat(chunks)),verbosity:0,
  isEvalSupported:false,useSystemFonts:false,disableFontFace:true,useWasm:false,
  enableXfa:false,useWorkerFetch:false,stopAtErrors:true}).promise
const pages=[]
let size=0
for(let n=1;n<=Math.min(pdf.numPages,80)&&size<600000;n++){
  const page=await pdf.getPage(n)
  const content=await page.getTextContent()
  const text=pageText(content.items)
  pages.push(text)
  size+=text.length
  page.cleanup()
}
const metadata=await pdf.getMetadata().catch(()=>null)
process.stdout.write(JSON.stringify({title:metadata?.info?.Title?.slice(0,220)||'',pages,count:pdf.numPages}))
