import React,{useState} from 'react'
export function LinkedInRetry({turn,openComputer,api}){
  const [busy,working]=useState(false),[response,set]=useState(null)
  const query=turn.linkedinQuery
  async function retry(){
    working(true)
    try{
      const data=await api('/api/linkedin/resume',{turn:turn.id,query})
      set(data)
    }catch(error){set({error:error.message})}
    finally{working(false)}
  }
  return <section className="outreachCard stack" dir="rtl">
    <strong>{query?<>جست‌وجوی لینکدین · <bdi>{query}</bdi></>:'لینکدین'}</strong>
    {response?.status==='found'?response.results.map(row=>
      <button key={row.url} type="button" onClick={()=>openComputer(row.url)}><bdi>{row.title}</bdi></button>):
      <>
        <small role="status">{busy?'دارم آگهی‌های قابل مشاهده رو بررسی می‌کنم…':response?.error||
          (response?.status==='no_visible_jobs'?'آگهی قابل مشاهده‌ای پیدا نشد.':response?.status==='unavailable'?'صفحه در دسترس نیست. اول مرورگر رو بررسی کن.':
          query?'در کامپیوتر همراه وارد لینکدین شو و بعد همین جست‌وجو رو ادامه بده. فقط عنوان و لینک آگهی‌ها اینجا نمایش داده می‌شن.':'در کامپیوتر همراه وارد لینکدین شو و دوباره درخواست جست‌وجو بده.')}</small>
        <div className="row" style={{flexWrap:'wrap'}}>
          <button type="button" disabled={busy} onClick={()=>openComputer('https://www.linkedin.com/login')}>ورود به لینکدین در کامپیوتر من</button>
          {query&&['done','failed'].includes(turn.status)&&<button type="button" className="primary" disabled={busy} onClick={retry}>ادامهٔ جست‌وجو</button>}
        </div>
      </>}
  </section>
}
