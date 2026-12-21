import React,{useCallback,useEffect,useState} from 'react'
import {RotateCw} from 'lucide-react'

const roleLabels={owner:'مدیر اصلی',admin:'مدیر دوم',member:'کاربر عادی'}
const faInt=n=>Number(n||0).toLocaleString('fa-IR')
const usd=(n,digits=4)=>'$'+(Number(n||0)<0?'-':'')+Math.abs(Number(n||0)).toFixed(digits)

export function PilotTelemetry({api,notify}){
  const [data,setData]=useState(null)
  const [loading,setLoading]=useState(false)

  const load=useCallback(async(silent=false)=>{
    setLoading(true)
    try{
      const report=await api('/api/pilot/telemetry')
      setData(report)
    }catch(e){
      if(!silent)notify?.(e.message)
    }finally{
      setLoading(false)
    }
  },[api,notify])

  useEffect(()=>{load(true)},[load])

  const totals=data?.totals
  const zeroShare=totals?.completedTurns>0
    ? ((totals.zeroModelTurns/totals.completedTurns)*100).toFixed(1)
    : '0.0'

  return <div className="panel stack">
    <div className="row">
      <strong className="fill">پایش زندهٔ هزینه و مهارت‌های پایلوت</strong>
      {data?.month&&<small className="skillBadge" dir="ltr">{data.month}</small>}
      <button disabled={loading} title="به‌روزرسانی آمار پایلوت" aria-label="به‌روزرسانی آمار پایلوت" onClick={()=>load(false)}>
        <RotateCw size={15}/>
      </button>
    </div>
    {!data&&loading&&<small className="muted">در حال خواندن دفتر کل مصرف…</small>}
    {data&&<>
      <small className="muted">
        بر اساس هزینهٔ تسویه‌شدهٔ OpenRouter (با کارمزد {data.openRouterFeePct}٪) و سهم سرور <span dir="ltr">{usd(data.serverUSDPerSeat,2)}</span> در برابر پلن <span dir="ltr">{usd(data.planPriceUSD,0)}</span> ماهانهٔ هر کاربر فعال.
      </small>
      <div className="row" style={{flexWrap:'wrap',gap:8}}>
        <span className="skillBadge">نوبت کامل: {faInt(totals.completedTurns)}</span>
        <span className="skillBadge">بدون مدل: {faInt(totals.zeroModelTurns)} (<span dir="ltr">{zeroShare}%</span>)</span>
        <span className="skillBadge">تکرار مهارت صفر‌دلاری: {faInt(totals.replayedSkillTurns)}</span>
        <span className="skillBadge">هزینهٔ مدل: <span dir="ltr">{usd(totals.billedModelUSD,4)}</span></span>
        <span className="skillBadge">
          حاشیهٔ سود کل: <span dir="ltr">{totals.grossMarginPct}% ({totals.netMarginUSD>=0?'+':''}{usd(totals.netMarginUSD,2)})</span>
        </span>
      </div>
      {data.seats?.length>0&&<div className="skillTableWrap">
        <table className="skillMiniTable">
          <thead>
            <tr>
              <th>نقش</th>
              <th>نوبت‌ها</th>
              <th>بدون مدل</th>
              <th>مهارت ۰$</th>
              <th>درخواست مدل</th>
              <th>هزینهٔ مدل</th>
              <th>سود از ۱۵$</th>
            </tr>
          </thead>
          <tbody>
            {data.seats.map(seat=><tr key={seat.seat}>
              <td>{roleLabels[seat.role]||seat.role}</td>
              <td>{faInt(seat.completedTurns)}</td>
              <td dir="ltr">{seat.zeroModelSharePct}%</td>
              <td>{faInt(seat.replayedSkillTurns)}</td>
              <td>{faInt(seat.llmRequests)}</td>
              <td dir="ltr">{usd(seat.billedModelUSD,4)}</td>
              <td dir="ltr">{seat.netMarginUSD>=0?'+':''}{usd(seat.netMarginUSD,2)} ({seat.grossMarginPct}%)</td>
            </tr>)}
          </tbody>
        </table>
      </div>}
    </>}
  </div>
}
