#!/bin/bash
cd "C:/Users/lmh12/Desktop/公考小究"
PID=$1
while powershell -NoProfile -Command "if (Get-Process -Id $PID -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }" >/dev/null 2>&1; do
  sleep 15
done
echo "[supervisor] previous generator exited; starting repair loop"
for i in 1 2 3 4 5; do
  node tools/fenbi-answers-pdf.mjs --concurrency 12
  if node tools/verify-answer-pdfs.mjs; then
    echo "[supervisor] ALL PASS on attempt $i"
    exit 0
  fi
  echo "[supervisor] verify failed on attempt $i; removing invalid PDFs"
  node -e '
const fs=require("fs"),path=require("path");
const c=JSON.parse(fs.readFileSync("gongkao-app/题库/catalog.json","utf8"));
for(const p of c.papers){const base=String(p.pdfFile).replace(/\.pdf$/,"");const f=path.join("gongkao-app/题库答案及解析",p.folder,base+"-答案与解析.pdf");if(fs.existsSync(f)){const b=fs.readFileSync(f);const tail=b.subarray(Math.max(0,b.length-2048)).toString("latin1");if(b.length<10000||!tail.includes("%%EOF")){fs.unlinkSync(f);console.log("removed",f)}}}
'
done
echo "[supervisor] FAILED after 5 attempts"
exit 1
