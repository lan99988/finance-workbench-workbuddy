/** Business dates use the Base's Asia/Shanghai calendar, independent of host TZ.
 * Audit timestamps remain UTC ISO instants; do not use this helper for created_at.
 */
const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
export function shanghaiToday(now=new Date()){
 const instant=now instanceof Date?now:new Date(now);
 if(!Number.isFinite(instant.getTime()))throw new RangeError('Invalid calendar instant');
 const parts=Object.fromEntries(formatter.formatToParts(instant).map(p=>[p.type,p.value]));
 return `${parts.year}-${parts.month}-${parts.day}`;
}
