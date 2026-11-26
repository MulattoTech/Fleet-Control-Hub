/* Fleet workspace catalog and read-only Mission Control evidence. No agent writes. */
(() => {
  'use strict';
  const $=id=>document.getElementById(id);
  const node=(tag,className,text)=>{const n=document.createElement(tag);if(className)n.className=className;if(text!==undefined)n.textContent=String(text);return n;};
  const repositoryLink=(repo)=>{
    const a=node('a','project-repo',repo);a.href='https://github.com/'+repo;a.rel='noopener noreferrer';a.target='_blank';return a;
  };
  const builtins=[{name:'MJobs',repository:'MulattoTech/MJobs',link:'/fleet/',description:'Installed project controller · native MJobs Fleet'},
    {name:'BabyTracker',repository:'MulattoTech/BabyTracker',link:'/babytracker/',description:'Installed project controller · same owner-authenticated native view locally and online'}];
  const isLocal=['127.0.0.1','localhost'].includes(location.hostname);

  function renderProjects(projects){
    const holder=$('tracked-list'),openWorkspaces=new Set();let focusedWorkspace=null;
    for(const details of holder.querySelectorAll('details.workspace-paths')){
      if(details.open)openWorkspaces.add(details.dataset.repository);
      if(details.querySelector('summary')===document.activeElement)focusedWorkspace=details.dataset.repository;
    }
    holder.replaceChildren();
    for(const p of [...builtins,...projects]){
      const card=node('article','tracked-card'),header=node('div','tracked-card-header');
      const name=node('h3','',p.name),badge=node('span','tracked-mode',p.kind==='read-only'?'Tracking only':'Controller installed');header.append(name,badge);
      const description=node('p','',p.description||'GitHub repository tracked without automatic agent execution.');
      const links=node('div','tracked-card-links');links.append(repositoryLink(p.repository));
      if(p.link){
        const open=node('a','action',p.name==='MJobs'?'Fleet controls':'BabyTracker controls');open.href=p.link;links.append(open);
      }
      card.append(header,description,links);
      if(p.kind==='read-only'){
        const count=Number.isInteger(p.workspaceCount)?p.workspaceCount:0;
        card.append(node('p','fd-footnote',count+' registered workspace'+(count===1?'':'s')+' · no controller adapter yet'));
        if(isLocal&&Array.isArray(p.workspaces)&&p.workspaces.length){
          const details=node('details','workspace-paths'),summary=node('summary','','Local workspace paths');
          details.dataset.repository=p.repository.toLowerCase();details.open=openWorkspaces.has(details.dataset.repository);details.append(summary);
          const list=node('ul');for(const item of p.workspaces)list.append(node('li','',item));details.append(list);card.append(details);
        }
      }
      holder.append(card);
      const details=card.querySelector('details.workspace-paths');
      if(details&&details.dataset.repository===focusedWorkspace)details.querySelector('summary').focus({preventScroll:true});
    }
  }
  let loadingProjects=false;
  async function refreshProjects(){
    if(loadingProjects)return;loadingProjects=true;
    try{const response=await fetch('/api/projects',{cache:'no-store',signal:AbortSignal.timeout(5000)});
      const data=await response.json();if(!response.ok||!Array.isArray(data.projects))throw Error('Registry unavailable');
      renderProjects(data.projects);$('projects-freshness').textContent=data.projects.length+' additional repo'+(data.projects.length===1?'':'s')+' registered';
    }catch{$('projects-freshness').textContent='Project registry unavailable';}
    finally{loadingProjects=false;}
  }
  async function registerProject(event){
    event.preventDefault();const form=event.currentTarget,submit=$('add-project-submit'),feedback=$('project-feedback');
    if(submit.disabled)return;
    const values=new FormData(form),workspaceText=String(values.get('workspaces')||'');
    const body={repository:String(values.get('repository')||'').trim(),name:String(values.get('name')||'').trim(),workspaces:workspaceText.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)};
    submit.disabled=true;feedback.textContent='Registering metadata only. No code or agents will be started.';
    try{
      const session=await fetch('/api/session',{cache:'no-store'});if(!session.ok)throw Error('Action session unavailable');
      const actionToken=(await session.json()).token;
      const response=await fetch('/api/projects',{method:'POST',headers:{'content-type':'application/json','x-fleet-hub':actionToken},body:JSON.stringify(body)});
      const data=await response.json();if(!response.ok)throw Error(data.error||'Registration was refused');
      feedback.textContent=data.registered.name+' registered for read-only tracking. Add a reviewed controller adapter to enable actions.';
      form.reset();await refreshProjects();
    }catch(e){feedback.textContent='Registration not confirmed: '+e.message+'. Review the current list before retrying.';}
    finally{submit.disabled=false;}
  }

  const metric=(title,value,detail)=>{const item=node('div','mission-metric');item.append(node('span','',title),node('strong','fd-num',value),node('small','',detail));return item;};
  let loadingMission=false;
  async function refreshMission(){
    if(loadingMission)return;loadingMission=true;
    try{
      const response=await fetch('/api/mission-status',{cache:'no-store',signal:AbortSignal.timeout(6000)});
      const data=await response.json();if(!response.ok)throw Error('Status unavailable');
      const holder=$('mission-metrics'),areaHolder=$('mission-areas'),previousDetails=areaHolder.querySelector('details.mission-area-details');
      const areaOpen=previousDetails?.open===true,areaFocused=previousDetails?.querySelector('summary')===document.activeElement;
      holder.replaceChildren();areaHolder.replaceChildren();
      if(!data.available){$('mission-freshness').textContent='Offline / not verified';$('mission-warning').textContent=data.reason||'Mission Control is unavailable. No acceptance counts are inferred.';return;}
      for(const [label,row] of [['Original acceptance',data.original],['Reference gaps',data.reference]]){
        const percent=row.total>0?new Intl.NumberFormat(undefined,{style:'percent',maximumFractionDigits:1}).format(row.pass/row.total):'Unavailable';
        holder.append(metric(label,row.total>0?percent+' complete':percent,row.pass+' / '+row.total+' PASS · '+row.partial+' partial · '+row.notRun+' not run'));
      }
      const p1=Array.isArray(data.priorities)?data.priorities.find(p=>p.name==='P1'):null;
      if(p1)holder.append(metric('P1 requirements',p1.pass+' / '+p1.total+' PASS',p1.partial+' partial · '+p1.notRun+' not run'));
      holder.append(metric('Release readiness',data.releaseReadiness,data.checkpointCurrent?'Local checkpoint current':'Local checkpoint not verified'));
      const gitStatus=data.githubSynced===true?'Checkout matches GitHub':data.githubSynced===false?'Checkout differs from GitHub':'Checkout match unknown';
      holder.append(metric('Checkout revision',gitStatus,data.githubMainSha?'GitHub main '+data.githubMainSha.slice(0,12)+' · counts are a local snapshot':'GitHub SHA unavailable'));
      if(Array.isArray(data.areas)&&data.areas.length){
        const details=node('details','mission-area-details'),summary=node('summary','','Requirement area breakdown · '+data.areas.length+' areas');details.open=areaOpen;details.append(summary);
        for(const area of data.areas){
          const row=node('div','mission-area'),name=node('span','',area.name),progress=node('meter');
          progress.min=0;progress.max=area.total||1;progress.value=area.pass;
          progress.setAttribute('aria-label',area.name+' fully accepted requirements');
          row.append(name,progress,node('small','',area.pass+' / '+area.total+' PASS · '+area.partial+' partial'));details.append(row);
        }
        areaHolder.append(details);
        if(areaFocused)summary.focus({preventScroll:true});
      }
      $('mission-freshness').textContent='Observed '+(data.observedAt?new Date(data.observedAt).toLocaleTimeString():'recently');
      $('mission-warning').textContent=data.warning||'Acceptance means verified PASS in the canonical matrices, not merely an open or merged PR.';
    }catch{$('mission-metrics').replaceChildren();$('mission-areas').replaceChildren();$('mission-freshness').textContent='Status unavailable';$('mission-warning').textContent='Mission Control could not be contacted; no previous acceptance metrics are presented as current.';}
    finally{loadingMission=false;}
  }

  let loadingDevelopment=false;
  async function refreshDevelopment(){
    if(loadingDevelopment)return;loadingDevelopment=true;
    const holder=$('implementation-metrics');
    try{
      const response=await fetch('/api/development',{cache:'no-store',signal:AbortSignal.timeout(6000)});
      const data=await response.json();
      if(!response.ok||data.available!==true||!data.checkpoint||
         ![data.commitsSinceCheckpoint,data.commitsLast24h,data.mergeCommitsSinceCheckpoint,
           data.confirmedRequirementMappings,data.validatedRequirementMappings,data.linkedNotAccepted,
           data.unmappedCommits].every(Number.isSafeInteger))throw Error('Development evidence unavailable');
      holder.replaceChildren();
      const observedDay=data.observedDeltas?.day;
      const signed=n=>Number.isSafeInteger(n)?(n>0?'+'+n:String(n)):'n/a';
      for(const key of ['hour','day','week']){
        const row=data.activityWindows?.[key];if(!row||![row.commits,row.mergeCommits,row.requirementsWithIntegratedWork,row.requirementsWithValidatedWork].every(Number.isSafeInteger))continue;
        holder.append(metric(row.label,row.commits+' main commit'+(row.commits===1?'':'s')+' · '+row.mergeCommits+' merge'+(row.mergeCommits===1?'':'s'),
          row.requirementsWithIntegratedWork+' mapped requirements with integrated work · '+row.requirementsWithValidatedWork+' with PASS validation trailers'));
      }
      if(observedDay?.available){
        holder.append(metric('Observed 24h delta',signed(observedDay.mainCommitDelta)+' main commits',
          'formal acceptance '+signed(observedDay.acceptancePassDelta)+' PASS · exact Hub observations since '+new Date(observedDay.baselineAt).toLocaleTimeString()));
      }else if(data.history?.persistent){
        holder.append(metric('Durable history baseline',Number.isSafeInteger(data.history.sampleCount)?data.history.sampleCount.toLocaleString():'building',
          'sanitized Hub counters only · more comparison windows unlock as history ages'));
      }
      holder.append(metric('Main commits since accepted checkpoint',data.commitsSinceCheckpoint.toLocaleString(),
        data.commitsLast24h+' in the last 24h · '+data.mergeCommitsSinceCheckpoint+' merge commits'));
      holder.append(metric('Requirement-linked main work',data.confirmedRequirementMappings.toLocaleString(),
        data.validatedRequirementMappings+' have PASS validation trailers · explicit Requirement: mappings'));
      holder.append(metric('Linked but not formally accepted',data.linkedNotAccepted.toLocaleString(),
        (data.mappingStatus?.PARTIAL||0)+' PARTIAL · '+(data.mappingStatus?.NOT_RUN||0)+' NOT_RUN · not assumed ready for approval'));
      holder.append(metric('Unmapped main commits',data.unmappedCommits.toLocaleString(),
        'Activity retained as activity · not converted into requirement completion'));
      holder.append(metric('Formal acceptance checkpoint',data.checkpoint.pass+' / '+data.checkpoint.total+' PASS',
        'unchanged unless canonical acceptance evidence is approved'));
      $('development-freshness').textContent='Main '+String(data.mainSha||'').slice(0,12)+' · checked '+new Date(data.observedAt).toLocaleTimeString();
      const since=new Date(data.checkpoint.asOf).toLocaleString();
      if(observedDay?.available&&observedDay.acceptancePassDelta===0&&Number.isSafeInteger(observedDay.mainCommitDelta)&&observedDay.mainCommitDelta>0){
        $('implementation-warning').textContent='Formal acceptance has not automatically moved: the Hub observed '+observedDay.mainCommitDelta+' additional main commits over the comparison window while canonical PASS changed by 0. Development, integration, validation and acceptance remain separate.';
      }else{
        $('implementation-warning').textContent='Formal acceptance has not automatically moved because no newer approved acceptance checkpoint is being inferred. These implementation/integration signals are derived from main since '+since+'.';
      }
    }catch{
      holder.replaceChildren();
      $('development-freshness').textContent='Implementation evidence unavailable';
      $('implementation-warning').textContent='Local MJobs main history or requirement mapping could not be verified. No implementation count is inferred; formal acceptance remains authoritative.';
    }finally{loadingDevelopment=false;}
  }

  let loadingDelivery=false;
  async function refreshDelivery(){
    if(loadingDelivery)return;loadingDelivery=true;
    const holder=$('delivery-metrics');
    try{
      const response=await fetch('/api/delivery',{cache:'no-store',signal:AbortSignal.timeout(6000)});
      const data=await response.json();
      if(!response.ok||data.available!==true||
         ![data.openTotal,data.openDrafts,data.mergedSince].every(Number.isSafeInteger)||
         typeof data.sinceUTC!=='string')throw Error('GitHub delivery unavailable');
      holder.replaceChildren();
      holder.append(metric('Open pull requests',data.openTotal.toLocaleString(),data.openDrafts+' drafts included · not yet merged'));
      holder.append(metric('Merged since '+data.sinceUTC,data.mergedSince.toLocaleString(),'GitHub merged PRs · not requirements accepted'));
      $('delivery-freshness').textContent='GitHub checked '+new Date(data.observedAt).toLocaleTimeString();
      $('delivery-warning').textContent=data.note||'Pull request activity does not establish requirement acceptance or active agents.';
    }catch{
      holder.replaceChildren();
      $('delivery-freshness').textContent='GitHub activity unavailable';
      $('delivery-warning').textContent='Current pull request counts could not be verified. This does not mean zero work; canonical acceptance remains separate.';
    }finally{loadingDelivery=false;}
  }

  let loadingActivity=false;
  async function readActivity(path){
    const response=await fetch(path,{cache:'no-store',signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw Error('Activity source unavailable');
    return response.json();
  }

  function isRecent(timestamp,maxAgeMs){
    const age=Date.now()-Date.parse(timestamp);
    return age>=-10000&&age<=maxAgeMs;
  }

  async function refreshActivity(){
    const holder=$('observability-metrics'),status=$('observability-freshness');
    if(!holder||loadingActivity)return;
    loadingActivity=true;
    try{
      const [native,health,telemetry,desktop]=await Promise.allSettled([
        readActivity('/fleet/api/state'),
        readActivity('/mission-control/analytics/collector-status.json'),
        readActivity('/mission-control/analytics/analytics.json'),
        readActivity('/mission-control/analytics/desktop-activity.json')
      ]);
      holder.replaceChildren();
      const freshNative=native.value?.offline!==true&&isRecent(native.value?.timestamp,30000);
      const roster=freshNative?native.value.summary:null;
      const hasRoster=[roster?.working,roster?.total].every(n=>Number.isSafeInteger(n)&&n>=0)&&roster.working<=roster.total;
      const sample=telemetry.value;
      const receipt=health.value;
      const liveSample=receipt?.available===true&&receipt.reasonCode==='OK'&&
        isRecent(receipt.checkedAt,90000)&&sample?.generatedAt===receipt.lastSuccessAt&&isRecent(sample?.generatedAt,90000);
      const counts=liveSample?sample.summary:null;
      const observedRoster=counts?{executing:counts.executing,total:counts.agents}:
        hasRoster?{executing:roster.working,total:roster.total}:null;
      const activity=Array.isArray(desktop.value?.projects)?desktop.value.projects.find(row=>row?.project_id==='mjobs'):null;
      const liveDesktop=activity?.status==='fresh'&&isRecent(desktop.value.exported_at,90000)&&
        isRecent(activity.observed_at,60000)?activity:null;
      const format=n=>Number.isSafeInteger(n)&&n>=0?n.toLocaleString():'Unavailable';
      holder.append(metric('AO agents executing',observedRoster?format(observedRoster.executing)+' / '+format(observedRoster.total):'Unavailable',
        counts?'MJobs native collector':'MJobs native roster'));
      const trackerAvailable=[health,telemetry,desktop].some(result=>result.status==='fulfilled');
      if(trackerAvailable){
        holder.append(
          metric('Completed AO turns',format(counts?.completedTurns),'Last 24 hours'),
          metric('AO output tokens',format(counts?.outputTokens),'Recorded usage · last 24 hours'),
          metric('Recent Codex sessions',format(liveDesktop?.counts?.session_count),'MJobs workspace observations'),
          metric('Observed Codex output tokens',format(liveDesktop?.observed_output_tokens),'Sampled sessions · may overlap AO usage')
        );
      }
      const tracker=$('tracker-link');
      tracker.hidden=!trackerAvailable&&!isLocal;
      tracker.href=trackerAvailable?'/mission-control/analytics/#overview':'http://127.0.0.1:20800/mission-control/analytics/';
      tracker.textContent=trackerAvailable?'Fleet Tracker':'Live Fleet Atlas';
      const latest=liveSample?sample.generatedAt:hasRoster?native.value.timestamp:null;
      status.textContent=latest?'Observed '+new Date(latest).toLocaleTimeString():'AO source unavailable';
    }finally{loadingActivity=false;}
  }

  const babyNav=document.querySelector('aside nav a[href="http://127.0.0.1:4319/"]');
  if(babyNav){babyNav.href='/babytracker/';babyNav.classList.remove('local-only');}
  if(!isLocal)document.querySelectorAll('.local-only').forEach(n=>{n.hidden=true;});
  $('add-project-form').addEventListener('submit',registerProject);
  if(!isLocal)document.querySelectorAll('.remote-only').forEach(n=>{n.hidden=false;});
  $('refresh').addEventListener('click',()=>{refreshProjects();refreshMission();refreshDevelopment();refreshDelivery();refreshActivity();});
  refreshProjects();refreshMission();refreshDevelopment();refreshDelivery();refreshActivity();
  setInterval(refreshProjects,15000);setInterval(refreshMission,5000);setInterval(refreshDevelopment,12000);setInterval(refreshDelivery,30000);
  setInterval(()=>{if(!document.hidden)refreshActivity();},15000);
  if($('observability-metrics'))document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshActivity();});
})();
