// Parse locally. Only the two fields used by Hamrah are ever submitted.
export function googleClient(raw,origin){
  const invalid=()=>{throw Error('فایل تنظیمات برنامهٔ وب گوگل رو انتخاب کن.')}
  if(typeof raw!=='string'||raw.length>20000)invalid()
  let web
  try{web=JSON.parse(raw)?.web}catch{invalid()}
  if(typeof web?.client_id!=='string'||web.client_id.length>256||!/^[-\w]+\.apps\.googleusercontent\.com$/.test(web.client_id)||
     typeof web.client_secret!=='string'||!/^[-.\w]{12,256}$/.test(web.client_secret))invalid()
  if(!Array.isArray(web.redirect_uris)||!web.redirect_uris.includes(origin+'/api/gmail/callback'))
    throw Error('آدرس بازگشت این سایت رو در گوگل ثبت کن و فایل تازه رو بگیر.')
  return {clientId:web.client_id,clientSecret:web.client_secret}
}
