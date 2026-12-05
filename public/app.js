(() => {
  "use strict";
  const API = { bookings: "/api/bookings?limit=100", results: "/api/results?limit=100", sync: "/api/sync", credits: "/api/monthly_credits", liveCredits: "/api/monthly_credits?source=live" };
  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY="fitbot_admin_token";
  function readDeviceToken() {
    try { return sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY) || ""; }
    catch (_) { return ""; }
  }
  function forgetDeviceToken() {
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) {}
    try { localStorage.removeItem(TOKEN_KEY); } catch (_) {}
  }
  function rememberDeviceToken(token, remember) {
    try { sessionStorage.setItem(TOKEN_KEY,token); } catch (_) {}
    try {
      if(remember) localStorage.setItem(TOKEN_KEY,token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (_) {}
  }
  function isDeviceRemembered() {
    try { return Boolean(localStorage.getItem(TOKEN_KEY)); } catch (_) { return false; }
  }
  const state = { token: readDeviceToken(), bookings: [], results: [], incidentEvents: [], monitor: null, editingBookingId: null, editingIdempotencyKey: null, editingFingerprint: null, historyPerson: "all", historyStatus: "all", historyFrom: "", historyTo: "", calendarYear: new Date().getFullYear(), calendarMonth: new Date().getMonth(), selectedCalendarDate: null, monthlyCredits: null, monthlyCreditsReadOnly: false, liveCredits: null, liveCreditsFetchedAt: 0, quotaMonth: null, bookingMode: "unknown", environment: "", detailed: false, submissionKeys: null, submissionFingerprint: null };
  const LIVE_CREDITS_CACHE_MS = 15 * 60 * 1000;
  const LIVE_CREDITS_FAILURE_PAUSE_MS = 2 * 60 * 1000;
  const personName = (id) => id === "person_1" ? "Joan" : id === "person_2" ? "Paula" : id || "—";
  const statusName = (status) => ({
    scheduled:"Programada", pending_schedule:"Pendiente", scheduling:"Programando",
    dry_run:"Simulación completada", processing:"En proceso",
    booking_confirmed:"Reserva confirmada", already_booked:"Ya reservada",
    booking_failed:"Error de reserva", schedule_failed:"Error al programar", preopening_risk:"Riesgo antes de la apertura",
    outcome_unconfirmed:"Resultado sin confirmar", booking_missed:"Ventana caducada", cancelled:"Cancelada", replaced:"Sustituida"
  }[status] || status || "Desconocido");
  const dateTime = (value, withTime = true) => {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat("es-ES", withTime
      ? { dateStyle:"medium", timeStyle:"short", timeZone:"Europe/Madrid" }
      : { dateStyle:"medium", timeZone:"Europe/Madrid" }).format(date);
  };
  const classDate = (date, time) => {
    if (!date) return "—";
    const parsed = new Date(date + "T" + (time || "00:00") + ":00");
    return new Intl.DateTimeFormat("es-ES",{weekday:"short",day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit",timeZone:"Europe/Madrid"}).format(parsed);
  };
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const statusClass = (status) => "status-" + String(status || "").replace(/[^a-z_]/g,"");
  let toastTimer;
  function toast(message) {
    const el=$("toast"); el.textContent=message; el.classList.add("show");
    clearTimeout(toastTimer); toastTimer=setTimeout(()=>el.classList.remove("show"),3000);
  }
  function showDashboard(visible) {
    $("auth-panel").hidden=visible; $("dashboard").hidden=!visible;
    $("logout-button").hidden=!visible; $("refresh-button").hidden=!visible;
    $("toggle-detail").hidden=!visible;
    if(!visible) $("environment-indicator").hidden=true;
    else renderEnvironment();
  }
  function renderEnvironment() {
    const preview=state.environment==="preview";
    const unverified=state.environment!=="production" && !preview;
    $("environment-label").textContent=preview?"PREVIEW":unverified?"ENTORNO SIN VERIFICAR":"";
    $("environment-indicator").hidden=$("dashboard").hidden || !(preview||unverified);
  }
  function renderMode() {
    const preview=state.environment==="preview";
    renderEnvironment();
    const mode=preview?"Preview · solo lectura":state.bookingMode==="live"?"Reservas reales activadas":state.bookingMode==="simulation"?"Sin reservas reales · Simulación":"Estado no verificado";
    $("booking-mode-title").textContent=mode;
    $("booking-mode-detail").textContent=preview?"No se pueden programar reservas desde Preview":state.bookingMode==="live"?"Las programaciones ejecutan reservas reales":state.bookingMode==="simulation"?"DRY_RUN=true · no se reservarán clases en AimHarder":"No se puede confirmar la activación de reservas reales";
    $("booking-mode-card").dataset.mode=preview?"preview":state.bookingMode;
    $("schedule-button").disabled=preview||state.bookingMode==="unknown";
  }
  function setView(detailed) {
    state.detailed=Boolean(detailed);
    $("dashboard").dataset.view=state.detailed?"detailed":"simple";
    const toggleLabel=state.detailed?"Volver a vista sencilla":"Abrir visión detallada";
    $("toggle-detail").querySelector(".detail-toggle-label").textContent=toggleLabel;
    $("toggle-detail").setAttribute("aria-label",toggleLabel);
    $("toggle-detail").title=toggleLabel;
    $("toggle-detail").setAttribute("aria-pressed",String(state.detailed));
    try { localStorage.setItem("fitbot_detailed_view",state.detailed?"1":"0"); } catch (_) {}
    setAgendaView(state.detailed?"history":"calendar");
    renderCalendar();
    renderQuotaWarnings();
  }
  $("toggle-detail").addEventListener("click",()=>setView(!state.detailed));
  async function request(path, options={}) {
    const response = await fetch(path, {
      ...options,
      headers: { "Authorization":"Bearer "+state.token, ...(options.headers || {}) },
      cache:"no-store"
    });
    const data = await response.json().catch(()=>({error:"Respuesta no válida del servidor"}));
    if (response.status === 401) {
      state.token=""; forgetDeviceToken(); showDashboard(false);
      throw new Error("Token no válido o sesión caducada. Vuelve a conectarte.");
    }
    if (!response.ok) throw new Error(data.error || "Error HTTP "+response.status);
    return data;
  }
  function renderSyncNotice(result) {
    const el=$("sync-notice");
    el.hidden=true;
    el.className="sync-notice";
    el.textContent="";
    if(!result) return;
    if(result.error) {
      el.classList.add("is-warning");
      el.textContent="No se ha podido completar la sincronización con AimHarder. Comprueba el estado de las reservas antes de tomar decisiones; podría haber cambios parciales.";
      el.hidden=false;
      return;
    }
    const discrepancies=result.discrepancies||[];
    const unverified=result.unverified||[];
    const reasonLabels={
      credentials_unavailable:"credenciales no disponibles",
      account_unavailable:"cuenta no disponible",
      classes_unavailable:"AimHarder no ha devuelto las clases",
      class_not_resolved:"no se ha encontrado una coincidencia exacta de la clase",
      unknown_booking_state:"AimHarder ha devuelto un estado de reserva desconocido",
      fitbot_status_update_failed:"no se ha podido actualizar el estado interno de FitBot",
      ambiguous_external_class:"la clase reservada aparece duplicada en AimHarder",
      fitbot_import_failed:"AimHarder confirma la reserva, pero no se ha podido guardar en FitBot"
    };
    const sections=[];
    if(result.read_only) {
      sections.push("<strong>Preview en modo de solo lectura.</strong><small>Esta vista comparte Redis con Production en el plan gratuito. Puedes consultar los datos y comprobar AimHarder, pero Preview no modificará reservas, historial ni programaciones.</small>");
    }
    if(discrepancies.length) {
      const items=discrepancies.map(item=>"<li><strong>"+escapeHtml(personName(item.person_id))+"</strong> · "+escapeHtml(item.name)+" · "+escapeHtml(classDate(item.date,item.time))+"</li>").join("");
      const synced=discrepancies.filter(item=>item.fitbot_status_updated).length;
      const failed=discrepancies.length-synced;
      const summary=result.read_only
        ? "No se ha modificado ninguna reserva en FitBot porque Preview está en modo de solo lectura."
        : synced
          ? synced+" reserva"+(synced===1?"":"s")+" marcada"+(synced===1?"":"s")+" como cancelada"+(synced===1?"":"s")+" también en FitBot. El historial se conserva."
          : "FitBot no ha podido actualizar el estado interno.";
      sections.push("<strong>Se han detectado "+discrepancies.length+" reserva"+(discrepancies.length===1?"":"s")+" que ya no aparece"+(discrepancies.length===1?"":"n")+" como reservada en AimHarder:</strong><ul>"+items+"</ul><small>"+summary+(failed?" "+failed+" no se han podido sincronizar.":"")+"</small>");
    }
    const externalBookings=result.external_bookings||[];
    if(externalBookings.length) {
      const items=externalBookings.map(item=>"<li><strong>"+escapeHtml(personName(item.person_id))+"</strong> · "+escapeHtml(item.name)+" · "+escapeHtml(classDate(item.date,item.time))+"</li>").join("");
      const summary=result.imported
        ? result.imported+" reserva"+(result.imported===1?" importada":"s importadas")+" en FitBot. No se ha enviado ninguna reserva a AimHarder ni se han creado tareas QStash."
        : externalBookings.length+" reserva"+(externalBookings.length===1?" externa detectada":"s externas detectadas")+". Pendientes de importación autorizada; esta consulta no ha importado ninguna ni ha enviado reservas a AimHarder o QStash.";
      const importAction=!result.read_only && !result.imported
        ? '<button class="outline-button import-external-button" type="button" data-import-external="true">Importar '+externalBookings.length+' reservas en FitBot</button>'
        : "";
      sections.push("<strong>Reservas encontradas directamente en AimHarder:</strong><ul>"+items+"</ul><small>"+summary+"</small>"+importAction);
    }
    if(unverified.length) {
      const items=unverified.map(item=>{
        const diagnostic=item.reason==="unknown_booking_state"
          ? " (bookState: "+escapeHtml(String(item.observed_book_state))+" · tipo "+escapeHtml(item.observed_book_state_type||"desconocido")+")"
          : "";
        return "<li><strong>"+escapeHtml(personName(item.person_id))+"</strong> · "+escapeHtml(item.name)+" · "+escapeHtml(classDate(item.date,item.time))+" — "+escapeHtml(reasonLabels[item.reason]||"motivo no identificado")+diagnostic+"</li>";
      }).join("");
      sections.push("<strong>Hay "+unverified.length+" reserva"+(unverified.length===1?"":"s")+" que no se han podido verificar.</strong><ul>"+items+"</ul><small>"+result.checked+" comprobadas. Estas reservas no se han marcado como canceladas.</small>");
    }
    if(sections.length) {
      el.classList.add("is-warning");
      el.innerHTML=sections.join("<hr>");
      el.hidden=false;
    } else if(result.checked) {
      toast("Sincronización completada: "+result.checked+" reserva"+(result.checked===1?"":"s")+" verificadas.");
    }
  }
  async function connect(token, remember=isDeviceRemembered()) {
    if(state.token!==token){state.liveCredits=null;state.liveCreditsFetchedAt=0;}
    state.token=token;
    const sessionInfo=await request("/api/bookings?limit=1");
    state.environment=sessionInfo.environment||"";
    state.bookingMode=sessionInfo.booking_mode||"unknown";
    renderMode();
    rememberDeviceToken(token,remember);
    showDashboard(true);
    if(new URLSearchParams(location.search).get("nova_one_off")==="1" && state.environment==="production" && state.bookingMode==="live"){
      if(confirm("Programar SOLO para Joan: Studio Nova, sábado 5/12 a las 12:00. ¿Confirmar?")){
        try {
          const result=await request("/api/bookings",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({nova_one_off:true})});
          alert("Nova: "+result.status+" | QStash: "+(result.booking?.message_id||"sin confirmar")+" | ID: "+(result.booking?.id||""));
        } catch(error){alert("Nova: "+error.message);}
      }
      history.replaceState(null,"",location.pathname);
    }
    let syncResult;
    try { syncResult=await request(API.sync); }
    catch(error) { syncResult={error:error.message}; }
    await refreshAll();
    renderSyncNotice(syncResult);
  }
  function renderStats() {
    const counts = state.bookings.reduce((acc,b)=>{acc[b.status]=(acc[b.status]||0)+1;return acc;},{});
    $("stat-scheduled").textContent=(counts.scheduled||0)+(counts.pending_schedule||0)+(counts.scheduling||0);
    $("stat-dry-run").textContent=counts.dry_run||0;
    const errors=(counts.schedule_failed||0)+(counts.booking_failed||0)+(counts.outcome_unconfirmed||0)+(counts.booking_missed||0);
    $("stat-errors").textContent=errors;
    document.querySelector('[data-stat="incidents"]').dataset.empty=String(errors===0);
  }
  function renderHealth() {
    const el=$("health-strip");
    const last=state.monitor?.last_reconciliation;
    const lastMs=last ? Date.parse(last) : NaN;
    const age=Date.now()-lastMs;
    const healthy=state.monitor?.state==="healthy" && Number.isFinite(age) && age>=-60000 && age<=20*60000;
    const preview=state.environment==="preview";
    const simulation=state.bookingMode!=="live";
    el.dataset.state=preview?"preview":simulation?"unknown":healthy?"healthy":last?"delayed":"unknown";
    $("health-status").textContent=preview?"Preview · solo lectura":simulation?"Vigilancia sin verificar":healthy?"Vigilancia al día":last?"Vigilancia retrasada":"Sin datos de vigilancia";
    $("health-last").textContent="Última comprobación: "+(Number.isFinite(lastMs)?dateTime(last):"sin registros");
    const next=state.bookings.filter(b=>["scheduled","pending_schedule","scheduling"].includes(b.status) && Number.isFinite(Date.parse(b.opens_at)) && Date.parse(b.opens_at)>Date.now())
      .sort((a,b)=>Date.parse(a.opens_at)-Date.parse(b.opens_at))[0];
    $("health-next").textContent=next
      ? "Próxima reserva automática: "+dateTime(next.opens_at)+" · "+personName(next.person_id)
      : "Sin reservas automáticas pendientes";
  }
  setInterval(()=>{ if(!$('dashboard').hidden) renderHealth(); },60000);
  const quotaPolicy = {
    countedStatuses: new Set(["scheduled","pending_schedule","scheduling","processing","booking_confirmed","already_booked","outcome_unconfirmed"]),
    uncertainStatuses: new Set(["outcome_unconfirmed"]),
    members: [
      {id:"person_1",name:"Joan",classes:17,openBox:4},
      {id:"person_2",name:"Paula",classes:13,openBox:4}
    ]
  };
  function madridMonthKey(date=new Date()) {
    const parts=new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Madrid",year:"numeric",month:"2-digit"}).formatToParts(date);
    const year=parts.find(part=>part.type==="year").value;
    const month=parts.find(part=>part.type==="month").value;
    return year+"-"+month;
  }
  function nextMonthKey(monthKey) {
    const year=Number(monthKey.slice(0,4)), month=Number(monthKey.slice(5,7));
    return month===12 ? (year+1)+"-01" : year+"-"+String(month+1).padStart(2,"0");
  }
  function quotaMonthLabel(monthKey) {
    const monthDate=new Date(monthKey+"-01T12:00:00Z");
    return new Intl.DateTimeFormat("es-ES",{month:"long",year:"numeric",timeZone:"Europe/Madrid"}).format(monthDate);
  }
  function selectedQuotaMonth() {
    const current=madridMonthKey();
    const next=nextMonthKey(current);
    return state.quotaMonth===next?next:current;
  }
  function updateQuotaMonthSelector() {
    const current=madridMonthKey(), next=nextMonthKey(current);
    const select=$("quota-month-select");
    const choices=[[current,quotaMonthLabel(current)],[next,quotaMonthLabel(next)]];
    if(select.options.length!==2 || Array.from(select.options).some((option,i)=>option.value!==choices[i][0])){
      select.innerHTML="";
      choices.forEach(([value,label])=>{
        const option=document.createElement("option");
        option.value=value;option.textContent=label;select.append(option);
      });
    }
    state.quotaMonth=selectedQuotaMonth();
    select.value=state.quotaMonth;
  }
  $("quota-month-select").addEventListener("change",event=>{
    state.quotaMonth=event.target.value;
    renderQuotaWarnings();
  });
  $("class-date").addEventListener("change",event=>{
    const month=String(event.target.value||"").slice(0,7);
    const current=madridMonthKey(), next=nextMonthKey(current);
    if(month===current||month===next){
      state.quotaMonth=month;
      renderQuotaWarnings();
    }
  });
  function quotaActivityType(record) {
    if(record.activity_type==="open_box" || record.activity_type==="class") return record.activity_type;
    const activity=String(record.name||record.class||"").trim().toLocaleLowerCase("es");
    return activity==="open box" ? "open_box" : "class";
  }
  function quotaSummaries(monthKey, excludeId=null) {
    const futureMonth=monthKey!==madridMonthKey();
    const records=historyRecords().filter(record=>record.id!==excludeId && record.date && record.date.slice(0,7)===monthKey);
    const liveCurrent=!futureMonth && state.liveCredits?.month===monthKey && state.liveCredits?.interpretation==="committed_over_total";
    return quotaPolicy.members.map(member=>{
      const personRecords=records.filter(record=>record.person_id===member.id);
      const slot=record=>JSON.stringify([record.date,record.time]);
      const matching=type=>personRecords.filter(record=>quotaActivityType(record)===type);
      const confirmed=type=>new Set(matching(type).filter(record=>["booking_confirmed","already_booked"].includes(record.status)).map(slot));
      const pending=type=>new Set(matching(type).filter(record=>["scheduled","pending_schedule","scheduling","processing","outcome_unconfirmed"].includes(record.status) && !confirmed(type).has(slot(record))).map(slot)).size;
      const count=type=>confirmed(type).size+pending(type);
      const manual=state.monthlyCredits?.month===monthKey?state.monthlyCredits.counts?.[member.id]:null;
      const live=liveCurrent?state.liveCredits.members?.[member.id]:null;
      const quota=(category,limit)=>{
        const type=category==="classes"?"class":"open_box";
        const programmed=pending(type);
        if(futureMonth) {
          const upcoming=confirmed(type).size;
          const committed=upcoming+programmed;
          return {used:0,limit,source:"future_fitbot",committed,upcoming,programmed,free:limit-committed};
        }
        const b=live?.error===null?live.balances?.[category]:null;
        const valid=b?.verified===true && Number.isInteger(b.consumed) && b.consumed>=0
          && Number.isInteger(b.total) && b.total>0 && Number.isInteger(b.committed)
          && Number.isInteger(b.upcoming_reserved) && Number.isInteger(b.remaining)
          && b.consumed+b.upcoming_reserved===b.committed && b.committed+b.remaining===b.total;
        if(valid) return {used:b.consumed,limit:b.total,source:"live",committed:b.committed+programmed,upcoming:b.upcoming_reserved,programmed,free:b.remaining-programmed};
        const used=manual?.[category];
        return {used,limit,programmed,source:Number.isInteger(used)?"manual":"unknown"};
      };
      return {...member,classReservations:count("class"),openBoxReservations:count("open_box"),
        classesQuota:quota("classes",member.classes),openBoxQuota:quota("open_box",member.openBox)};
    });
  }
  function quotaAvailability(free) {
    return free<0?(-free)+" de más":free+" libres";
  }
  function programmingQuotaNotice(members,base,editingId) {
    const category=quotaActivityType(base)==="open_box"?"openBoxQuota":"classesQuota";
    return quotaSummaries(base.date.slice(0,7),editingId).filter(member=>members.includes(member.id) && Number.isInteger(member[category].free) && member[category].free<=0).map(member=>
      member.name+": esta programación supera el cupo previsto de "+(category==="openBoxQuota"?"Open Box":"clases")+" en "+(1-member[category].free)+". Puedes continuar."
    ).join(" | ");
  }
  function renderQuotaWarnings() {
    updateQuotaMonthSelector();
    const monthKey=selectedQuotaMonth();
    const futureMonth=monthKey!==madridMonthKey();
    $("quota-month").textContent=futureMonth?"Previsión basada en FitBot · no verificada en AimHarder":"Saldo del mes actual";
    const summaries=quotaSummaries(monthKey);
    const renderQuota=(label,quota,registered)=>{
      const {used,limit,source}=quota;
      if(source==="future_fitbot") return '<div class="quota-line"><span>'+label+'</span><strong>'+quota.committed+'/'+limit+' registradas en FitBot</strong></div>'+
        '<small class="muted">Mes siguiente · saldo AimHarder sin verificar · '+quotaAvailability(quota.free)+' · '+quota.programmed+' programadas, sin contar reservas externas</small>';
      if(!Number.isInteger(used)) return '<div class="quota-line"><span>'+label+'</span><strong>Consumo sin verificar</strong></div>'+
        '<small class="muted">Sin lectura válida de AimHarder ni respaldo manual · '+registered+' reservas registradas en FitBot</small>';
      const total=source==="live"?quota.committed:used;
      const exceeded=total>limit, reached=total===limit;
      const status=exceeded?"Has superado la cuota: "+total+"/"+limit
        :reached?"Cuota alcanzada: "+used+"/"+limit:used+" de "+limit+" realizadas";
      const detail=source==="live"?
        "AimHarder en directo · "+quota.committed+" comprometidos ("+used+" realizadas + "+quota.upcoming+" reservadas + "+quota.programmed+" programadas) · "+quotaAvailability(quota.free)
        :"Respaldo manual · "+registered+" reservas registradas en FitBot";
      return '<div class="quota-line'+(reached||exceeded?' quota-warning':'')+(exceeded?' quota-exceeded':'')+'"><span>'+label+'</span><strong>'+status+'</strong></div>'+
        '<small class="muted">'+detail+'</small>';
    };
    const compactQuota=(label,quota)=>{
      if(quota.source==="future_fitbot") return '<div class="quota-mini"><span class="quota-mini-label">'+label+'</span>'+
        '<strong>'+quota.committed+'/'+quota.limit+' en FitBot</strong>'+
        '<span class="quota-mini-fraction">Nuevo mes · cupo independiente</span>'+
        '<small>Saldo de AimHarder por verificar · '+quotaAvailability(quota.free)+' · '+quota.programmed+' programadas</small></div>';
      if(quota.source==="live") return '<div class="quota-mini"><span class="quota-mini-label">'+label+'</span>'+
        '<strong class="quota-mini-free">'+quotaAvailability(quota.free)+'</strong>'+ 
        '<span class="quota-mini-fraction">'+quota.committed+'/'+quota.limit+' comprometidos</span>'+
        '<small>'+quota.used+' realizadas · '+quota.upcoming+' reservadas · '+quota.programmed+' programadas</small></div>';
      if(quota.source==="manual") return '<div class="quota-mini"><span class="quota-mini-label">'+label+'</span>'+
        '<strong>'+quota.used+' realizadas</strong><small>Respaldo manual · '+quota.programmed+' programadas · libres sin verificar</small></div>';
      return '<div class="quota-mini"><span class="quota-mini-label">'+label+'</span>'+
        '<strong>Sin verificar</strong><small>Consulta de AimHarder no disponible · '+quota.programmed+' programadas</small></div>';
    };
    $("quota-summary").innerHTML=state.detailed
      ? summaries.map(member=>
        '<article class="quota-person"><h3>'+member.name+'</h3>'+
        renderQuota("Clases",member.classesQuota,member.classReservations)+
        renderQuota("Open Box",member.openBoxQuota,member.openBoxReservations)+
        '</article>'
      ).join("")
      : summaries.map(member=>
        '<article class="quota-person quota-compact"><h3>'+member.name+'</h3>'+
        compactQuota("Clases",member.classesQuota)+
        compactQuota("Open Box",member.openBoxQuota)+
        '</article>'
      ).join("");
    $("monthly-credits-form").hidden=state.monthlyCreditsReadOnly||futureMonth;
    const saved=state.monthlyCredits?.month===monthKey?state.monthlyCredits.counts:null;
    const values=[
      ["credits-person-1-classes", saved?.person_1?.classes],
      ["credits-person-1-open-box", saved?.person_1?.open_box],
      ["credits-person-2-classes", saved?.person_2?.classes],
      ["credits-person-2-open-box", saved?.person_2?.open_box]
    ];
    values.forEach(([id,value])=>{
      const field=$(id);
      if(document.activeElement!==field) field.value=Number.isInteger(value)?String(value):"";
    });
  }
  const completedStatuses = new Set(["dry_run","booking_confirmed","already_booked"]);
  const incidentStatuses = new Set(["booking_failed","schedule_failed","preopening_risk","outcome_unconfirmed","incorrect_credentials","class_not_found","booking_missed"]);
  const pendingStatuses = new Set(["scheduled","pending_schedule","scheduling","processing"]);
  function historyCategory(status) {
    if (completedStatuses.has(status)) return "completed";
    if (status === "cancelled") return "cancelled";
    if (pendingStatuses.has(status)) return "pending";
    return "incident";
  }
  function historyRecords() {
    const resultById = new Map();
    state.results.forEach(result => {
      if (result.booking_id && !resultById.has(result.booking_id)) resultById.set(result.booking_id,result);
    });
    const records = state.bookings.filter(b=>b.status!=="replaced").map(b=>{
      const result=resultById.get(b.id);
      return {...b,...(result||{}),id:b.id,status:b.status==="cancelled"?b.status:(result?.status||b.status),name:b.name||result?.class||result?.name||"Reserva",date:b.date||result?.date,time:b.time||result?.time,person_id:b.person_id||result?.person_id,recorded_at:result?.recorded_at||b.updated_at||b.created_at};
    });
    const knownIds = new Set(state.bookings.map(booking=>booking.id));
    state.results.filter(r=>!r.booking_id || !knownIds.has(r.booking_id)).forEach((r,index)=>{
      records.push({...r,id:r.booking_id||("legacy-"+(r.recorded_at||index)),name:r.class||r.name||"Reserva",status:r.status||r.result});
    });
    return records.sort((a,b)=>String((b.date||"")+"T"+(b.time||"")).localeCompare(String((a.date||"")+"T"+(a.time||""))));
  }
  function renderBookings() {
    const rows=$("booking-rows");
    const all=historyRecords();
    const filtered=all.filter(b=>{
      if(state.historyPerson!=="all" && b.person_id!==state.historyPerson) return false;
      const category=historyCategory(b.status);
      if(state.historyStatus!=="all" && category!==state.historyStatus) return false;
      const date=b.date||"";
      if(state.historyFrom && (!date || date<state.historyFrom)) return false;
      if(state.historyTo && (!date || date>state.historyTo)) return false;
      return true;
    });
    $("history-count").textContent="Mostrando "+filtered.length+" de "+all.length;
    if (!filtered.length) { rows.innerHTML='<tr><td colspan="6" class="empty-state">No hay reservas que coincidan con estos filtros.</td></tr>'; return; }
    rows.innerHTML=filtered.map(b=>`<tr>
      <td><span class="person-pill">${escapeHtml(personName(b.person_id))}</span></td>
      <td>${escapeHtml(b.name)}</td>
      <td>${escapeHtml(classDate(b.date,b.time))}</td>
      <td><span class="status-pill ${statusClass(b.status)}">${escapeHtml(statusName(b.status))}</span>${b.status==="booking_missed"?'<small class="status-detail">La tarea llegó después de los 30 minutos disponibles.</small>':""}</td>
      <td>${escapeHtml(dateTime(b.recorded_at||b.updated_at||b.created_at))}<small class="muted" style="display:block">ID: ${escapeHtml(String(b.id||"").slice(0,8))}…</small></td>
      <td>${b.id && ["pending_schedule","schedule_failed","scheduling","scheduled"].includes(b.status) ? `<div class="row-actions"><button class="edit-button" type="button" data-edit-id="${escapeHtml(b.id)}">Editar</button><button class="cancel-button" type="button" data-cancel-id="${escapeHtml(b.id)}">${b.id==="95c09a6c64224815bbd65620beefcf61" && state.bookings.some(other=>other.id==="dd39cd88b67d4cc59b9607460bd7d45e"&&other.status==="scheduled")?"Cancelar duplicado":"Cancelar"}</button></div>` : "—"}</td>
    </tr>`).join("");
  }
  function calendarCategory(status) {
    if (status === "booking_confirmed" || status === "already_booked") return "completed";
    if (status === "scheduled") return "pending";
    return null;
  }
  function calendarMonthKey(year, month) {
    return year+"-"+String(month+1).padStart(2,"0");
  }
  function calendarAllowedMonth(monthKey, currentMonth) {
    return monthKey===currentMonth || monthKey===nextMonthKey(currentMonth);
  }
  function clampCalendarMonth() {
    const current=madridMonthKey();
    const active=calendarMonthKey(state.calendarYear,state.calendarMonth);
    if(!calendarAllowedMonth(active,current)) {
      const [year,month]=current.split("-").map(Number);
      state.calendarYear=year;
      state.calendarMonth=month-1;
      state.selectedCalendarDate=null;
    }
    $("calendar-prev").disabled=calendarMonthKey(state.calendarYear,state.calendarMonth)===current;
    $("calendar-next").disabled=calendarMonthKey(state.calendarYear,state.calendarMonth)===nextMonthKey(current);
  }
  function calendarDateKey(year, month, day) {
    return calendarMonthKey(year,month)+"-"+String(day).padStart(2,"0");
  }
  function groupCalendarEvents(records) {
    const groups=new Map();
    records.forEach(item=>{
      const key=JSON.stringify([item.date,item.time,item.name]);
      if(!groups.has(key)) groups.set(key,{...item,participants:[],statuses:[]});
      const group=groups.get(key);
      if(!group.participants.includes(item.person_id)) group.participants.push(item.person_id);
      group.statuses.push(item.status);
    });
    return Array.from(groups.values()).map(group=>({
      ...group,
      participants:group.participants.sort(),
      status:group.statuses.every(status=>status===group.statuses[0])
        ?group.statuses[0]:"mixed",
    }));
  }
  function calendarPeople(item) {
    return item.participants.map(personName).join(" y ");
  }
  function calendarEventStatus(item) {
    return item.status==="mixed"?"Estados diferentes":statusName(item.status);
  }
  function renderCalendar() {
    clampCalendarMonth();
    const year=state.calendarYear, month=state.calendarMonth;
    const first=new Date(year,month,1);
    const daysInMonth=new Date(year,month+1,0).getDate();
    const mondayOffset=(first.getDay()+6)%7;
    const totalCells=Math.ceil((mondayOffset+daysInMonth)/7)*7;
    const monthKey=calendarMonthKey(year,month);
    const monthLabel=new Intl.DateTimeFormat("es-ES",{month:"long",year:"numeric"}).format(first);
    $("calendar-month-title").textContent=monthLabel.charAt(0).toLocaleUpperCase("es-ES")+monthLabel.slice(1);
    const monthRecords=historyRecords().filter(item=>
      item.date && item.date.slice(0,7)===monthKey &&
      (item.status==="booking_confirmed" || item.status==="already_booked" || item.status==="scheduled" || item.status==="pending_schedule" || item.status==="scheduling" || item.status==="processing") &&
      (state.detailed || (item.date+"T"+(item.time||"00:00"))>=new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Madrid",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(new Date()).replace(" ","T"))
    );
    const byDate=new Map();
    groupCalendarEvents(monthRecords).forEach(item=>{
      if(!byDate.has(item.date)) byDate.set(item.date,[]);
      byDate.get(item.date).push(item);
    });
    byDate.forEach(events=>events.sort((a,b)=>String(a.time||"").localeCompare(String(b.time||""))));
    const today=new Date();
    const todayKey=calendarDateKey(today.getFullYear(),today.getMonth(),today.getDate());
    if(!state.selectedCalendarDate || state.selectedCalendarDate.slice(0,7)!==monthKey) {
      state.selectedCalendarDate=monthKey===calendarMonthKey(today.getFullYear(),today.getMonth())?todayKey:calendarDateKey(year,month,1);
    }
    const cells=[];
    for(let index=0;index<totalCells;index++){
      const day=index-mondayOffset+1;
      const inMonth=day>=1 && day<=daysInMonth;
      const dateKey=inMonth?calendarDateKey(year,month,day):"";
      const events=inMonth?(byDate.get(dateKey)||[]):[];
      const count=events.length;
      const classes=["calendar-day"];
      if(!inMonth) classes.push("is-outside");
      if(dateKey===todayKey) classes.push("is-today");
      if(dateKey===state.selectedCalendarDate) classes.push("is-selected");
      const preview=events.slice(0,2).map(item=>'<span class="calendar-event '+(calendarCategory(item.status)||"")+'">'+escapeHtml(item.time||"—")+' · '+escapeHtml(calendarPeople(item))+'</span>').join("");
      const more=count>2?'<span class="calendar-more">+'+(count-2)+' más</span>':"";
      cells.push('<button class="'+classes.join(" ")+'" type="button" data-calendar-date="'+dateKey+'" '+(!inMonth?'disabled':'')+' aria-label="'+(inMonth?escapeHtml(day+" de "+monthLabel+", "+count+" clases"):"")+'" aria-pressed="'+(dateKey===state.selectedCalendarDate)+'"><span class="calendar-day-number">'+(inMonth?day:"")+'</span>'+preview+more+'</button>');
    }
    $("calendar-grid").innerHTML=cells.join("");
    const selected=(byDate.get(state.selectedCalendarDate)||[]).sort((a,b)=>String(a.time||"").localeCompare(String(b.time||"")));
    const selectedDate=state.selectedCalendarDate?new Date(state.selectedCalendarDate+"T12:00:00") : first;
    $("calendar-selected-title").textContent=new Intl.DateTimeFormat("es-ES",{weekday:"long",day:"numeric",month:"long"}).format(selectedDate);
    $("calendar-day-count").textContent=selected.length?selected.length+" clase"+(selected.length===1?"":"s"):"Sin clases";
    if(!selected.length) {
      $("calendar-day-events").innerHTML='<div class="empty-state">No hay clases registradas para este día.</div>';
      return;
    }
    $("calendar-day-events").innerHTML=selected.map(item=>'<article class="calendar-event-card"><div class="calendar-event-time">'+escapeHtml(item.time||"—")+'</div><div class="calendar-event-copy"><strong>'+escapeHtml(item.name||"Clase")+'</strong><small>'+escapeHtml(calendarPeople(item))+'</small>'+(item.status==="booking_missed"?'<small class="status-detail">Llegó fuera de la ventana de 30 min.</small>':"")+'</div><span class="status-pill '+statusClass(item.status)+'">'+escapeHtml(calendarEventStatus(item))+'</span></article>').join("");
  }
  function setCalendarMonth(year,month) {
    const date=new Date(year,month,1);
    if(!calendarAllowedMonth(calendarMonthKey(date.getFullYear(),date.getMonth()),madridMonthKey())) return;
    state.calendarYear=date.getFullYear();state.calendarMonth=date.getMonth();
    state.selectedCalendarDate=null;
    renderCalendar();
  }
  function renderActivity() {
    const entries=[];
    state.results.slice(0,8).forEach(r=>entries.push({
      title:r.message || r.detail || statusName(r.status || r.result),
      sub:[personName(r.person_id),r.activity || r.name,r.date && classDate(r.date,r.time)].filter(Boolean).join(" · "),
      time:r.recorded_at || r.updated_at || r.created_at,
      status:r.status || r.result
    }));
    if (!entries.length) state.bookings.filter(b=>b.status!=="replaced").slice(0,8).forEach(b=>entries.push({
      title:statusName(b.status)+" · "+(b.name||"Reserva"),
      sub:personName(b.person_id)+" · "+classDate(b.date,b.time),
      time:b.updated_at||b.created_at,status:b.status
    }));
    if (!entries.length) { $("activity-list").innerHTML='<div class="empty-state">Aún no hay actividad registrada.</div>'; return; }
    $("activity-list").innerHTML=entries.map(e=>`<div class="activity-item">
      <div class="activity-icon">${["dry_run","booking_confirmed","already_booked"].includes(e.status)?"✓":incidentStatuses.has(e.status)?"!":"↗"}</div>
      <div class="activity-copy"><strong>${escapeHtml(e.title)}</strong><small>${escapeHtml(e.sub||"FitBot")}</small></div>
      <time class="activity-time">${escapeHtml(dateTime(e.time))}</time>
    </div>`).join("");
  }
  function incidentHistoryEntries() {
    const byKey=new Map();
    const current=new Map(state.bookings.map(b=>[b.id,b]));
    const put=(entry)=>{
      const key=entry.booking_id+":"+entry.status;
      const previous=byKey.get(key);
      if(!previous || Date.parse(entry.recorded_at||0)>Date.parse(previous.recorded_at||0)) byKey.set(key,entry);
    };
    state.results.filter(r=>incidentStatuses.has(r.status)).forEach(r=>put({
      ...r,kind:"booking",name:r.class||r.name,recorded_at:r.recorded_at||r.updated_at
    }));
    state.bookings.filter(b=>incidentStatuses.has(b.status)).forEach(b=>{
      if(!byKey.has(b.id+":"+b.status)) put({
        ...b,booking_id:b.id,kind:"booking",recorded_at:b.updated_at||b.created_at
      });
    });
    state.incidentEvents.forEach(e=>{
      if(e.kind==="watchdog") {
        const key="watchdog:"+e.status+":"+e.recorded_at;
        byKey.set(key,{...e});
      } else if(e.kind==="booking") {
        const key=e.booking_id+":"+e.status;
        const previous=byKey.get(key);
        byKey.set(key,{...e,...(previous||{}),alerted_at:e.recorded_at,kind:"booking"});
      }
    });
    return [...byKey.values()].map(entry=>{
      if(entry.kind==="watchdog") return {...entry,resolution:"notice"};
      const booking=current.get(entry.booking_id);
      const currentStatus=booking?.status;
      const resolution=entry.status==="preopening_risk" && currentStatus==="scheduled"?"resolved"
        :entry.status==="preopening_risk" && ["pending_schedule","scheduling","schedule_failed"].includes(currentStatus)?"open"
        :completedStatuses.has(currentStatus)?"resolved"
        : currentStatus==="cancelled"||currentStatus==="replaced"?"closed"
        : incidentStatuses.has(currentStatus)?"open":"historical";
      return {...entry,resolution};
    }).sort((a,b)=>(Date.parse(b.recorded_at||0)||0)-(Date.parse(a.recorded_at||0)||0)).slice(0,50);
  }
  function renderIncidentHistory() {
    const all=incidentHistoryEntries();
    const filter=$("incident-filter").value;
    const entries=all.filter(e=>filter==="all" || (filter==="open"?e.resolution==="open":e.resolution==="resolved"||e.resolution==="closed"));
    $("incident-count").textContent=entries.length+" de "+all.length;
    if(!entries.length){$("incident-list").innerHTML='<div class="empty-state">'+(all.length?'No hay incidencias con este filtro.':'No hay incidencias registradas en el historial disponible.')+'</div>';return;}
    const resolutionName={open:"Pendiente",resolved:"Resuelta",closed:"Cerrada",historical:"Histórica",notice:"Aviso enviado"};
    const watchdogName={qstash_reconciliation_never_seen:"Sin actividad del reconciliador",qstash_reconciliation_stopped:"Vigilancia de QStash interrumpida"};
    $("incident-list").innerHTML=entries.map(e=>{
      const watchdog=e.kind==="watchdog";
      const label=watchdog?(watchdogName[e.status]||"Incidencia de vigilancia"):statusName(e.status);
      const detail=watchdog?"Vigilancia automática":personName(e.person_id)+" · "+(e.name||"Clase")+" · "+classDate(e.date,e.time);
      const delivery=e.alerted_at||watchdog?'<small>Aviso aceptado por Brevo</small>':'';
      return '<article class="incident-item"><span class="incident-symbol" aria-hidden="true">!</span><div class="incident-copy"><strong>'+escapeHtml(label)+'</strong><small>'+escapeHtml(detail)+'</small>'+delivery+'</div><div class="incident-meta"><span class="incident-resolution" data-resolution="'+escapeHtml(e.resolution)+'">'+escapeHtml(resolutionName[e.resolution])+'</span><time>'+escapeHtml(dateTime(e.recorded_at))+'</time></div></article>';
    }).join("");
  }
  $("incident-filter").addEventListener("change",renderIncidentHistory);
  async function refreshAll(initialBookings, forceLiveCredits=false) {
    const cacheAge=Date.now()-state.liveCreditsFetchedAt;
    const cacheLifetime=state.liveCredits?LIVE_CREDITS_CACHE_MS:LIVE_CREDITS_FAILURE_PAUSE_MS;
    const reuseCredits=!forceLiveCredits && state.liveCreditsFetchedAt>0 && cacheAge>=0 && cacheAge<cacheLifetime;
    const [bookingData,resultData,creditsData,liveCreditsData]=await Promise.all([
      initialBookings ? Promise.resolve(initialBookings) : request(API.bookings),
      request(API.results).catch(()=>({results:[]})),
      request(API.credits).catch(()=>null),
      reuseCredits ? Promise.resolve(state.liveCredits) : request(API.liveCredits).catch(()=>null)
    ]);
    state.bookings=bookingData.bookings||[];
    state.monitor=bookingData.monitor||null;
    state.environment=bookingData.environment||state.environment;
    state.bookingMode=bookingData.booking_mode||state.bookingMode;
    renderMode();
    state.results=resultData.results||[];
    state.incidentEvents=resultData.incidents||[];
    state.monthlyCredits=creditsData;
    state.liveCredits=liveCreditsData;
    if(!reuseCredits) state.liveCreditsFetchedAt=Date.now();
    state.monthlyCreditsReadOnly=creditsData?.read_only===true;
    renderStats(); renderHealth(); renderQuotaWarnings(); renderBookings(); renderActivity(); renderIncidentHistory(); renderCalendar();
    $("last-updated").textContent="Actualizado "+new Intl.DateTimeFormat("es-ES",{hour:"2-digit",minute:"2-digit"}).format(new Date());
  }
  $("monthly-credits-form").addEventListener("submit",async(event)=>{
    event.preventDefault();
    const button=$("save-monthly-credits");button.disabled=true;
    const parse=(id)=>{
      const raw=$(id).value.trim();
      if(!raw) return null;
      const value=Number(raw);
      if(!Number.isInteger(value)||value<0||value>100) throw new Error("Introduce un número entero entre 0 y 100.");
      return value;
    };
    try {
      const counts={
        person_1:{classes:parse("credits-person-1-classes"),open_box:parse("credits-person-1-open-box")},
        person_2:{classes:parse("credits-person-2-classes"),open_box:parse("credits-person-2-open-box")}
      };
      const data=await request(API.credits,{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({month:madridMonthKey(),counts})
      });
      state.monthlyCredits={...data,read_only:false};
      renderQuotaWarnings();
      toast("Créditos del mes guardados. Dato manual de AimHarder.");
    } catch(error){ toast("No se han guardado los créditos: "+error.message); }
    finally{button.disabled=false;}
  });
  $("auth-form").addEventListener("submit",async(event)=>{
    event.preventDefault(); const button=event.submitter; button.disabled=true; $("auth-error").textContent="";
    try { await connect($("admin-token").value.trim(),$("remember-device").checked); toast("Conectado a FitBot"); }
    catch(error){$("auth-error").textContent=error.message; state.token="";forgetDeviceToken();}
    finally{button.disabled=false;}
  });
  $("export-data").addEventListener("click",async()=>{
    const button=$("export-data");button.disabled=true;
    try {
      const data=await request("/api/export");
      const blob=new Blob([JSON.stringify(data,null,2)],{type:"application/json"});
      const url=URL.createObjectURL(blob);const link=document.createElement("a");
      link.href=url;link.download="fitbot-inventory.json";document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url);
      toast("Inventario descargado: "+data.bookings_count+" reservas y "+data.results_count+" resultados.");
    } catch(error) { toast("No se ha podido exportar el inventario: "+error.message); }
    finally { button.disabled=false; }
  });
  $("cleanup-tests").addEventListener("click",async()=>{
    const button=$("cleanup-tests");button.disabled=true;
    try {
      const preview=await request("/api/cleanup_tests");
      if(!preview.ready) throw new Error("La limpieza no está autorizada.");
      const latest=await request("/api/export");
      if(latest.bookings_count!==10||latest.results_count!==6) throw new Error("El inventario ha cambiado.");
      const blob=new Blob([JSON.stringify(latest,null,2)],{type:"application/json"});
      const url=URL.createObjectURL(blob),link=document.createElement("a");
      link.href=url;link.download="fitbot-backup-before-cleanup.json";
      document.body.appendChild(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
      const approved=confirm("Se ha preparado la descarga de una copia de seguridad. Comprueba que fitbot-backup-before-cleanup.json se haya guardado. La operación eliminará 9 registros antiguos de prueba y 5 resultados de simulación. Se conservará la reserva real cancelada y su resultado. ¿Confirmas que has guardado la copia y autorizas el borrado?");
      if(!approved) return;
      const result=await request("/api/cleanup_tests",{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({confirm_cleanup:true,backup_saved:true,snapshot:preview.snapshot})
      });
      toast("Limpieza completada: "+result.removed_bookings+" reservas de prueba y "+result.removed_simulation_results+" resultados.");
      await refreshAll();
    } catch(error) { toast("Limpieza no ejecutada: "+error.message); }
    finally { button.disabled=false; }
  });
  $("qstash-inventory").addEventListener("click",async()=>{
    const button=$("qstash-inventory");button.disabled=true;
    try {
      const data=await request("/api/qstash_inventory");
      const blob=new Blob([JSON.stringify(data,null,2)],{type:"application/json"});
      const url=URL.createObjectURL(blob);const link=document.createElement("a");
      link.href=url;link.download="fitbot-qstash-inventory.json";document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url);
      toast("Consulta QStash descargada: "+data.recent_logs.length+" eventos recientes y "+data.recurring_schedules.length+" programaciones recurrentes.");
    } catch(error) { toast("No se ha podido consultar QStash: "+error.message); }
    finally { button.disabled=false; }
  });
  $("qstash-messages").addEventListener("click",async()=>{
    const button=$("qstash-messages");button.disabled=true;
    try {
      const data=await request("/api/qstash_messages");
      const blob=new Blob([JSON.stringify(data,null,2)],{type:"application/json"});
      const url=URL.createObjectURL(blob);const link=document.createElement("a");
      link.href=url;link.download="fitbot-qstash-messages.json";document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url);
      toast("Comprobados "+data.checked_count+" mensajes de QStash en modo lectura.");
    } catch(error) { toast("No se han podido verificar los mensajes: "+error.message); }
    finally { button.disabled=false; }
  });
  $("recover-bookings").addEventListener("click",async()=>{
    if(state.environment!=="production"||state.bookingMode!=="live"){
      toast("La recuperación solo está disponible para reservas reales en Production.");return;
    }
    if(!confirm("FitBot intentará recuperar las programaciones fallidas ya existentes. Esta acción puede publicar tareas pendientes en QStash, pero NO reservará clases ahora en AimHarder ni creará nuevas reservas en FitBot. ¿Continuar?")) return;
    const button=$("recover-bookings");button.disabled=true;
    try {
      const data=await request("/api/reconcile");
      await refreshAll();
      toast("Recuperación: "+data.republished+" programadas · "+data.errors+" errores · "+data.missed+" fuera de plazo. Revisa el historial.");
    } catch(error) { toast("Recuperación no completada: "+error.message); }
    finally { button.disabled=false; }
  });
  $("calendar-backfill").addEventListener("click",async()=>{
    if(state.environment!=="production"||state.bookingMode!=="live"){
      toast("Solo disponible para reservas reales en Production.");return;
    }
    if(!confirm("¿Recuperar únicamente los eventos de Google Calendar para Joan del sábado 21/11: Strength & Conditioning 12:00 y Open Box 13:00? No se reservarán ni modificarán clases en AimHarder. La operación puede repetirse sin duplicar eventos.")) return;
    const button=$("calendar-backfill");button.disabled=true;
    try {
      const data=await request("/api/reconcile",{
        method:"PUT",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({booking_ids:[
          "ea704a49bb73449d9974ca007f50e14b",
          "dd39cd88b67d4cc59b9607460bd7d45e"
        ]})
      });
      toast("Google Calendar: "+data.created+" creados · "+data.already_exists+" existentes · "+data.failed+" errores.");
    } catch(error) { toast("No se han recuperado los eventos: "+error.message); }
    finally {button.disabled=false;}
  });
  $("logout-button").addEventListener("click",()=>{
    state.token="";forgetDeviceToken();$("remember-device").checked=false;$("admin-token").value="";state.bookingMode="unknown";state.liveCredits=null;state.liveCreditsFetchedAt=0;showDashboard(false);
  });
  async function refresh() {
    $("refresh-button").disabled=true;
    try { await refreshAll(undefined,true); toast("Datos actualizados"); }
    catch(error){toast(error.message);}
    finally{$("refresh-button").disabled=false;}
  }
  $("refresh-button").addEventListener("click",refresh);
  $("refresh-inline").addEventListener("click",refresh);
  $("sync-notice").addEventListener("click",async(event)=>{
    const button=event.target.closest("[data-import-external]");
    if(!button || button.disabled) return;
    if(!confirm("Se volverán a consultar las cuentas de AimHarder y se registrarán en FitBot únicamente las reservas que sigan confirmadas. No se crearán ni cancelarán reservas en AimHarder y no se programará ninguna tarea. ¿Continuar?")) return;
    button.disabled=true;
    button.textContent="Comprobando e importando…";
    try {
      const result=await request(API.sync,{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({confirm_import:true})
      });
      await refreshAll(undefined,true);
      const imported=result.imported||0;
      const failed=(result.discovery_unverified||[]).length;
      renderSyncNotice({
        read_only:false,
        external_bookings:result.imported_bookings||[],
        imported,
        discovery_unverified:result.discovery_unverified||[],
        discrepancies:[]
      });
      toast(imported+" reserva"+(imported===1?" importada":"s importadas")+" en FitBot"+(failed?"; "+failed+" sin verificar":""));
      if(!imported && !failed) $("sync-notice").hidden=true;
    } catch(error) {
      button.disabled=false;
      button.textContent="Reintentar importación";
      toast(error.message);
    }
  });
  function setAgendaView(view) {
    const showCalendar=!state.detailed||view==="calendar";
    $("calendar-panel").hidden=!showCalendar;
    $("history-panel").hidden=showCalendar;
    $("show-calendar").classList.toggle("is-active",showCalendar);
    $("show-history").classList.toggle("is-active",!showCalendar);
    $("show-calendar").setAttribute("aria-pressed",String(showCalendar));
    $("show-history").setAttribute("aria-pressed",String(!showCalendar));
    if(showCalendar) renderCalendar();
  }
  $("show-calendar").addEventListener("click",()=>setAgendaView("calendar"));
  $("show-history").addEventListener("click",()=>setAgendaView("history"));
  $("calendar-prev").addEventListener("click",()=>setCalendarMonth(state.calendarYear,state.calendarMonth-1));
  $("calendar-next").addEventListener("click",()=>setCalendarMonth(state.calendarYear,state.calendarMonth+1));
  $("calendar-today").addEventListener("click",()=>{
    const [year,month]=madridMonthKey().split("-").map(Number);
    setCalendarMonth(year,month-1);
  });
  $("calendar-grid").addEventListener("click",event=>{
    const day=event.target.closest("[data-calendar-date]");
    if(!day || !day.dataset.calendarDate) return;
    state.selectedCalendarDate=day.dataset.calendarDate;
    renderCalendar();
  });
  $("history-person").addEventListener("change",event=>{state.historyPerson=event.target.value;renderBookings();});
  $("history-status").addEventListener("change",event=>{state.historyStatus=event.target.value;renderBookings();});
  $("history-from").addEventListener("change",event=>{state.historyFrom=event.target.value;renderBookings();});
  $("history-to").addEventListener("change",event=>{state.historyTo=event.target.value;renderBookings();});
  $("history-clear").addEventListener("click",()=>{
    state.historyPerson="all";state.historyStatus="all";state.historyFrom="";state.historyTo="";
    $("history-person").value="all";$("history-status").value="all";$("history-from").value="";$("history-to").value="";
    renderBookings();
  });
  async function cancelBooking(button, bookingId) {
    try {
      await request("/api/bookings?id="+encodeURIComponent(bookingId),{method:"DELETE"});
      const booking=state.bookings.find(item=>item.id===bookingId);
      if(booking) booking.status="cancelled";
      renderStats();
      renderBookings();
      renderActivity();
      toast("Programación cancelada");
      refreshAll().catch(()=>toast("Cancelada, pero no se pudo actualizar el historial. Pulsa Actualizar."));
    } catch(error) {
      button.disabled=false;
      button.removeAttribute("aria-busy");
      button.textContent="Cancelar";
      toast(error.message);
    }
  }
  $("booking-rows").addEventListener("click",(event)=>{
    const editButton=event.target.closest("[data-edit-id]");
    if(editButton){
      const booking=state.bookings.find(item=>item.id===editButton.dataset.editId);
      if(!booking || editButton.disabled) return;
      state.editingBookingId=booking.id;
      state.editingIdempotencyKey=null;
      state.editingFingerprint=null;
      $("person").value=booking.person_id;
      $("activity").value=booking.name;
      $("class-date").value=booking.date;
      $("class-date").dispatchEvent(new Event("change"));
      $("class-time").value=booking.time;
      $("schedule-button").textContent="Guardar cambios →";
      $("stop-editing").hidden=false;
      $("booking-error").textContent="";
      $("booking-success").textContent="Editando la programación seleccionada. La anterior quedará como sustituida al guardar."; 
      $("booking-form").scrollIntoView({behavior:"smooth",block:"center"});
      return;
    }
    const button=event.target.closest("[data-cancel-id]");
    if(!button || button.disabled) return;
    const bookingId=button.dataset.cancelId;
    if(!confirm("¿Cancelar esta programación? Si QStash ya tiene el aviso, el webhook lo ignorará.")) return;
    button.disabled=true;
    button.textContent="Cancelando…";
    button.setAttribute("aria-busy","true");
    void cancelBooking(button,bookingId);
  });
  $("stop-editing").addEventListener("click",()=>{
    state.editingBookingId=null;
    state.editingIdempotencyKey=null;
    state.editingFingerprint=null;
    $("booking-form").reset();
    $("schedule-button").textContent="Programar reserva →";
    $("stop-editing").hidden=true;
    $("booking-error").textContent="";
    $("booking-success").textContent="";
  });
  $("booking-form").addEventListener("submit",async(event)=>{
    event.preventDefault();
    const button=$("schedule-button"), error=$("booking-error"), success=$("booking-success");
    error.textContent="";success.textContent="";button.disabled=true;
    const selection=$("person").value;
    const members=selection==="both"?["person_1","person_2"]:[selection];
    const base={date:$("class-date").value,time:$("class-time").value,name:$("activity").value};
    const editingId=state.editingBookingId;
    if(editingId && selection==="both") {
      error.textContent="Al editar una reserva, selecciona solo a Joan o Paula.";button.disabled=false;return;
    }
    if(state.environment==="preview"||state.bookingMode==="unknown") {
      error.textContent="Esta vista no permite programar reservas.";button.disabled=false;return;
    }
    const quotaNotice=programmingQuotaNotice(members,base,editingId);
    if(quotaNotice) toast(quotaNotice);
    const fingerprint=JSON.stringify({members,base,editingId});
    if(!state.submissionKeys||state.submissionFingerprint!==fingerprint){
      state.submissionFingerprint=fingerprint;
      state.submissionKeys=Object.fromEntries(members.map(id=>[id,"fitbot-ui-"+crypto.randomUUID()]));
    }
    const successes=[], failures=[];
    for(const person_id of members){
      const payload={person_id,...base};
      try {
        if(editingId && state.editingFingerprint!==JSON.stringify(payload)){
          state.editingFingerprint=JSON.stringify(payload);
          state.editingIdempotencyKey="fitbot-ui-"+crypto.randomUUID();
        }
        const key=editingId?state.editingIdempotencyKey:state.submissionKeys[person_id];
        const body=editingId?{id:editingId,...payload}:payload;
        const data=await request("/api/bookings",{
          method:editingId?"PATCH":"POST",
          headers:{"Content-Type":"application/json","Idempotency-Key":key},
          body:JSON.stringify(body)
        });
        successes.push({person_id,data});
      } catch(err){failures.push({person_id,message:err.message});}
    }
    if(successes.length){
      success.textContent=successes.map(({person_id,data})=>
        personName(person_id)+": "+(editingId?"cambios guardados":"programación creada")+" · "+
        statusName(data.status)+" · apertura "+dateTime(data.booking?.opens_at)
      ).join(" | ")+(quotaNotice?" | Aviso: "+quotaNotice:"");
      state.editingBookingId=null;state.editingIdempotencyKey=null;state.editingFingerprint=null;
      button.textContent="Programar reserva →";$("stop-editing").hidden=true;
      toast(successes.length+" programación"+(successes.length===1?" creada":"es creadas"));
    }
    if(failures.length){
      error.textContent=failures.map(({person_id,message})=>personName(person_id)+": "+message).join(" | ")+
        ". Puedes reintentar: se mantendrán los identificadores para evitar duplicados.";
    } else {
      state.submissionKeys=null;state.submissionFingerprint=null;
    }
    try { await refreshAll(); }
    catch(err){error.textContent+=(error.textContent?" | ":"")+"No se pudo actualizar el calendario: "+err.message;}
    button.disabled=state.environment==="preview"||state.bookingMode==="unknown";
  });
  const timeSelect=$("class-time");
  for(let minutes=7*60;minutes<=20*60+15;minutes+=15){
    const hour=String(Math.floor(minutes/60)).padStart(2,"0");
    const minute=String(minutes%60).padStart(2,"0");
    const value=hour+":"+minute;
    const option=document.createElement("option");
    option.value=value;
    option.textContent=value;
    timeSelect.append(option);
  }
  const now=new Date(); $("class-date").min=new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,10);
  let savedDetailed=false;
  try { savedDetailed=localStorage.getItem("fitbot_detailed_view")==="1"; } catch (_) {}
  setView(savedDetailed);
  $("remember-device").checked=isDeviceRemembered();
  if (state.token) {
    connect(state.token).catch((error)=>{showDashboard(false);$("auth-error").textContent=error.message;});
  } else showDashboard(false);
  // Installable Android PWA: no offline caching of authenticated bookings.
  if ("serviceWorker" in navigator) {
    window.addEventListener("load",()=>{
      navigator.serviceWorker.register("/sw.js").catch(()=>{
        // The website remains fully usable if service workers are unavailable.
      });
    });
  }
})();
