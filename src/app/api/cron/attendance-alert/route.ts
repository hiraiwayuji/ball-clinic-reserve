import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { pushLineToOwners, pushLineToStaff, sendEmailTo } from "@/lib/admin-notify";
export const dynamic = "force-dynamic"; export const runtime = "nodejs";
const CLINIC_ID = process.env.NEXT_PUBLIC_CLINIC_ID ?? "";
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return NextResponse.json({error:"unauthorized"},{status:401});
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {auth:{persistSession:false}});
  const now = new Date(); const jst = new Date(now.getTime()+9*3600e3);
  const date = jst.toISOString().slice(0,10); const mins = jst.getUTCHours()*60+jst.getUTCMinutes(); const dow = jst.getUTCDay();
  const {data:staff} = await db.from("reservation_staff").select("id,name,email,line_user_id").eq("clinic_id",CLINIC_ID).eq("is_active",true).eq("attendance_excluded",false).ilike("name","森川%");
  const actions:string[]=[];
  for (const s of staff??[]) {
    const [{data:ov},{data:wh},{data:att},{data:hol}] = await Promise.all([
      db.from("staff_working_overrides").select("start_time,kind").eq("clinic_id",CLINIC_ID).eq("staff_id",s.id).eq("date",date).neq("kind","break").maybeSingle(),
      db.from("staff_working_hours").select("start_time").eq("clinic_id",CLINIC_ID).eq("staff_id",s.id).eq("day_of_week",dow).maybeSingle(),
      db.from("staff_attendance").select("clock_in_at").eq("clinic_id",CLINIC_ID).eq("staff_id",s.id).eq("work_date",date).maybeSingle(),
      db.from("clinic_holidays").select("date").eq("clinic_id",CLINIC_ID).eq("date",date).maybeSingle(),
    ]);
    if (hol || ov?.kind==="off" || ov?.kind==="leave" || att?.clock_in_at) continue;
    const start = ov?.start_time ?? wh?.start_time; if(!start) continue;
    const [h,m]=String(start).slice(0,5).split(":").map(Number); const diff=mins-(h*60+m);
    if (diff>=5 && diff<10) {
      const text=`【打刻のお知らせ】${s.name}さん、出勤予定時刻を過ぎていますが打刻が確認できていません。打刻をお願いします。`;
      if(s.line_user_id) await pushLineToStaff(s.line_user_id,text); else if(s.email) await sendEmailTo([s.email],"打刻のお知らせ",text,"からだ鍼灸整骨院");
      actions.push("staff");
    }
    if (diff>=15 && diff<20) { await pushLineToOwners(CLINIC_ID, `【打刻未確認】${s.name}さんの出勤打刻が、予定時刻から15分過ぎても確認できていません。`); actions.push("owner"); }
  }
  return NextResponse.json({ok:true,actions});
}
