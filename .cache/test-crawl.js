javascript:void((async()=>{try{
const id=6050980;
const info=await fetch('https://tiku.fenbi.com/api/xingce/papers/'+id,{credentials:'include'}).then(r=>r.json());
const sol=await fetch('https://tiku.fenbi.com/api/xingce/universal/auth/solutions?type=7&id='+id+'&checkId='+info.encodeCheckInfo,{credentials:'include'}).then(r=>r.json());
const ids=sol.solutions.map(q=>q.id).join(',');
const kp=await fetch('https://tiku.fenbi.com/api/xingce/solution/keypoints?ids='+ids,{credentials:'include'}).then(r=>r.json());
const data=JSON.stringify({paperId:id,info,solutions:sol,keypoints:kp});
const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([data],{type:'application/json'}));a.download='regtest-6050980.json';document.body.appendChild(a);a.click();a.remove();
document.title='OK:'+sol.solutions.length+':'+kp.length;
}catch(e){document.title='ERR:'+e.message}})())
