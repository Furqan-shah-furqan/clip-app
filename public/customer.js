(async()=>{
  const form=document.getElementById('accountForm');
  const api=async(endpoint,body)=>{
    const r=await fetch('/api/customer/'+endpoint,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
    let data;try{data=await r.json();}catch{data={};}if(!r.ok){const error=new Error(data.error||`Request failed (${r.status})`);error.requestId=data.requestId||'';throw error;}return data;
  };
  let current={user:null,recoveryAvailable:false}, startupError='';
  try{current=await api('me');}catch(error){if(!form)return;startupError=error.message;}
  if(current.user)document.querySelectorAll('[data-customer-guest]').forEach(link=>link.hidden=true);
  const previous=localStorage.getItem('clipflow-customer-id');
  const id=current.user?.id||'';
  if(previous!==id){for(const key of Object.keys(localStorage))if((key.startsWith('clipflow')&&key!=='clipflow-theme')||['currentClips','activeGenerationJobId'].includes(key))localStorage.removeItem(key);sessionStorage.clear();localStorage.setItem('clipflow-customer-id',id);}
  if(!form){
    if(!current.user){location.replace('/account.html');return;}
    const button=document.getElementById('customerSignOut');
    if(button)button.addEventListener('click',async()=>{button.disabled=true;try{await api('logout',{});location.replace('/account.html');}catch(error){button.disabled=false;document.getElementById('settingsStatus').textContent=error.message;}});
    return;
  }
  if(current.user && !location.hash.startsWith('#reset=')){location.replace('/');return;}
  const status=document.getElementById('formStatus');
  let mode=location.hash.startsWith('#reset=')?'reset':location.hash==='#register'?'register':'login';
  const token=mode==='reset'?location.hash.slice(7):'';
  if(token)history.replaceState(null,'',location.pathname);
  window.addEventListener('hashchange',()=>{if(location.hash.startsWith('#reset='))location.reload();});
  const theme=()=>document.documentElement.classList.toggle('theme-dark',localStorage.getItem('clipflow-theme')!=='light');theme();
  document.getElementById('themeButton').onclick=()=>{localStorage.setItem('clipflow-theme',document.documentElement.classList.contains('theme-dark')?'light':'dark');theme();};
  function show(next){mode=next;status.textContent=startupError;document.getElementById('nameLabel').hidden=mode!=='register';document.getElementById('emailLabel').hidden=mode==='reset';document.getElementById('email').required=mode!=='reset';document.getElementById('passwordLabel').hidden=mode==='forgot';document.getElementById('password').required=mode!=='forgot';document.getElementById('password').autocomplete=mode==='login'?'current-password':'new-password';const title={login:'Welcome back',register:'Create your workspace',forgot:'Recover your account',reset:'Set a new password'}[mode];document.getElementById('formTitle').textContent=title;document.getElementById('submitButton').textContent={login:'Sign in',register:'Create account',forgot:'Send recovery link',reset:'Update password'}[mode];document.querySelectorAll('[data-mode]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.mode===mode)));document.querySelector('.tabs').hidden=['forgot','reset'].includes(mode);document.getElementById('forgotButton').hidden=!current.recoveryAvailable||mode!=='login';document.getElementById('backLogin').hidden=!['forgot','reset'].includes(mode);}
  document.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>show(b.dataset.mode));document.getElementById('forgotButton').onclick=()=>show('forgot');show(mode);
  form.onsubmit=async event=>{event.preventDefault();const button=document.getElementById('submitButton');button.disabled=true;status.textContent='Please wait…';try{const data=await api(mode,{email:document.getElementById('email').value,password:document.getElementById('password').value,name:document.getElementById('name').value,token});if(['login','register'].includes(mode))location.replace('/');else status.textContent=data.message;}catch(error){status.textContent=error.requestId?`${error.message} Reference: ${error.requestId}`:error.message||'Could not reach ClipFlow. Check your connection and try again.';}finally{button.disabled=false;}};
})();
