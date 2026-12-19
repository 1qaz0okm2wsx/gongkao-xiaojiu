(async()=>{try{
const cap='http://127.0.0.1:8788';const cat=await fetch(cap+'/catalog.json').then(r=>r.json());
const p=cat.papers.find(x=>x.paperId===6050980);
const info=await fetch('https://tiku.fenbi.com/api/xingce/papers/'+p.paperId,{credentials:'include'}).then(r=>r.json());
const sol=await fetch('https://tiku.fenbi.com/api/xingce/universal/auth/solutions?type=7&id='+p.paperId+'&checkId='+info.encodeCheckInfo,{credentials:'include'}).then(r=>r.json());
const ids=sol.solutions.map(q=>q.id).join(',');
const kp=await fetch('https://tiku.fenbi.com/api/xingce/solution/keypoints?ids='+ids,{credentials:'include'}).then(r=>r.json());
const a=await fetch(cap+'/paper?paperId='+p.paperId,{method:'POST',body:JSON.stringify({paperId:p.paperId,info,solutions:sol,keypoints:kp})});const at=await a.text();
const pr=await fetch('https://urlimg.fenbi.com/api/pdf/tiku/xingce/paper/'+p.paperId,{credentials:'include'});const b=await pr.blob();
const c=await fetch(cap+'/pdf?paperId='+p.paperId,{method:'POST',body:b});const ct=await c.text();
document.title='CAP:'+cat.papers.length+':'+sol.solutions.length+':'+pr.status+':'+at+ct;
}catch(e){document.title='ERR:'+e.message}})()
