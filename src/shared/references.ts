// Context budgets count Unicode code points; never split a surrogate pair.
export function allocate<T extends {id:string;body:string}>(messages:T[], priority?:string, shared=false) {
  const lengths=messages.map(m=>Array.from(m.body))
  const sizes=lengths.map(()=>0)
  let left=8000
  const pin=messages.findIndex(m=>m.id===priority)
  if(pin>=0){sizes[pin]=Math.min(left,lengths[pin].length);left-=sizes[pin]}
  const order=messages.map((_,i)=>i).filter(i=>i!==pin)
  if(shared)order.sort((a,b)=>lengths[a].length-lengths[b].length)
  for(const [j,i] of order.entries()){
    sizes[i]=Math.min(lengths[i].length,shared?Math.floor(left/(order.length-j)):left)
    left-=sizes[i]
  }
  return messages.map((m,i)=>({...m,originalChars:lengths[i].length,deliveredChars:sizes[i],
    truncated:sizes[i]<lengths[i].length,body:lengths[i].slice(0,sizes[i]).join('')}))
}
