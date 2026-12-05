import importlib.util,sys
spec=importlib.util.spec_from_file_location("d",__import__("pathlib").Path(__file__).resolve().parents[2] / "register-data.py");d=importlib.util.module_from_spec(spec);spec.loader.exec_module(d)
I=["None","Low","Med","High","Critical"];L=["Rare","Unlikely","Common","Usual","Certain"]
def col(s): return ("#92d050","#000") if s<=4 else ("#ffff00","#000") if s<=9 else ("#ff6600","#000") if s<=16 else ("#c00000","#fff")
def grid(title,ki,kl):
  h=f'<div class="g"><h3>{title}</h3><table><tr><td></td>'+''.join(f'<th>{x}</th>' for x in I)+'</tr>'
  for li in range(5,0,-1):
    h+=f'<tr><th class="r">{L[li-1]}</th>'
    for ii in range(1,6):
      ids=[r[0] for r in d.RISKS if r[ki]==ii and r[kl]==li]; bg,fg=col(ii*li)
      h+=f'<td style="background:{bg};color:{fg}">{" ".join(ids)}</td>'
    h+='</tr>'
  return h+'</table></div>'
open(sys.argv[1],'w').write('<!doctype html><meta charset=utf-8><style>body{margin:0;font:13px Arial;color:#0f2c59}.w{display:flex;gap:30px;padding:16px;width:1100px}h3{margin:0 0 6px}table{border-collapse:collapse}td,th{border:1px solid #fff;width:92px;height:56px;text-align:center;font-size:12px;font-weight:bold}th{background:#e3e9f0;height:26px}th.r{width:70px}.n{font-size:11.5px;color:#5a6577;padding:0 16px 12px}</style><div class=w>'+grid("Inherent risk",4,5)+grid("Residual risk",11,12)+'</div><div class=n>Columns are impact, rows are likelihood. Score = impact x likelihood: Low 1 to 4, Medium 5 to 9, High 10 to 16, Critical 17 to 25.</div>')
