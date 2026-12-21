// Read a short JSON manifest followed by the raw files in order. Never accept
// file paths, URLs or commands from the parent. stdout is reserved for PDF data.
import {PDFDocument} from 'pdf-lib'

const pageKeys=new Set(['Type','Parent','Resources','Contents','MediaBox','CropBox','BleedBox',
  'TrimBox','ArtBox','Rotate','UserUnit','Group'])
async function merge(){
  let total=0
  const chunks=[]
  for await(const chunk of process.stdin){
    total+=chunk.length
    if(total>60*1024*1024+8192)throw Error()
    chunks.push(chunk)
  }
  const input=Buffer.concat(chunks,total)
  chunks.length=0
  const split=input.indexOf(10)
  if(split<1||split>8192)throw Error()
  const parts=JSON.parse(input.toString('utf8',0,split))
  if(!Array.isArray(parts)||!parts.length||parts.length>25)throw Error()
  const result=await PDFDocument.create()
  let offset=split+1
  for(const {size,pages} of parts){
    if(!Number.isSafeInteger(size)||size<8||offset+size>input.length||!Array.isArray(pages)||
      !pages.length||result.getPageCount()+pages.length>200)throw Error()
    const source=await PDFDocument.load(input.subarray(offset,offset+size),{
      ignoreEncryption:false,updateMetadata:false,throwOnInvalidObject:true
    })
    offset+=size
    if(source.isEncrypted||source.context.trailerInfo.Encrypt)return 2
    const count=source.getPageCount()
    if(pages.some(n=>!Number.isSafeInteger(n)||n<1||n>count))return 3
    // Copy static page content only. Drop annotations, form widgets, page
    // actions and non-rendering references before copying the object graph.
    for(const n of new Set(pages)){
      const {node}=source.getPage(n-1)
      for(const key of node.keys())if(!pageKeys.has(key.decodeText()))node.delete(key)
    }
    const selected=await result.copyPages(source,pages.map(n=>n-1))
    for(const page of selected)result.addPage(page)
  }
  if(offset!==input.length)throw Error()
  const output=await result.save({addDefaultPage:false,updateFieldAppearances:false})
  if(output.length>20*1024*1024)return 4
  process.stdout.write(output)
  return 0
}

try{process.exitCode=await merge()}
catch(error){process.exitCode=/document .* is encrypted/i.test(error?.message)?2:1}
