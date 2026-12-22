import { LISTAS } from '../../config'
import { actualizarEnBloque } from '../../graph/batch'
import { listarGranjas, type GranjaSP } from '../../graph/catalogos'
import { listarTodo } from '../../graph/client'
import { consecutivoEnOtraGranja } from '../../graph/inspecciones'
import { QUEUE_KEY } from '../../offline/cola'
import { estado } from '../../state'
import { showToast } from '../../ui/avisos'

/**
 * Administrar → Consecutivos: corrige la granja y/o el consecutivo de todos los pulmones de una granja +
 * consecutivo en la lista InspeccionPulmones (por ejemplo, si el técnico escogió mal la granja o digitó mal
 * el consecutivo). Cambia consecutivo, granja_id, granja_nombre y Title (granja-consecutivo-orden); los datos
 * del pulmón no se tocan. Si el destino ya existe, los pulmones se unen a él siempre que no se repita
 * ningún número de orden.
 */

interface Reg { id: string; consec: string; orden: number; fecha: string }

let granjas: GranjaSP[] = []
let granjaSel: GranjaSP | null = null
let regs: Reg[] = []

const body = () => document.getElementById('adm-body')!
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
const nombre = (g: GranjaSP) => g.NombreVista || g.Title
const n = (x: number) => x.toLocaleString('es-CO')

export async function pintarConsecutivos() {
  granjaSel = null
  regs = []
  body().innerHTML = `<div class="adm-form"><h3>Corregir consecutivo o granja</h3>
    <p style="font-size:13px;color:var(--muted);line-height:1.5;margin-bottom:10px">Busque el consecutivo o escoja la granja. El cambio se hace en <b>todos</b> los pulmones de ese consecutivo en SharePoint (granja, consecutivo y Título); no cambia los datos del pulmón.</p>
    <label class="lbl">Buscar consecutivo</label>
    <div class="adm-bar"><input type="text" id="cs-buscar" inputmode="numeric" autocomplete="off" placeholder="Ej: 128"><button class="adm-add" id="cs-btn-buscar">Buscar</button></div>
    <label class="lbl">Granja <span style="text-transform:none;font-weight:400">(opcional)</span></label><select id="cs-granja"><option value="">Cargando granjas…</option></select></div>
    <div id="cs-cuerpo"></div>`
  if (!navigator.onLine) { $('cs-cuerpo').innerHTML = '<div class="adm-msg">Necesita conexión a internet.</div>'; return }
  try {
    if (!granjas.length) granjas = (await listarGranjas()).sort((a, b) => nombre(a).localeCompare(nombre(b), 'es'))
  } catch (e) {
    $('cs-cuerpo').innerHTML = `<div class="adm-msg">No se pudieron leer las granjas: ${esc((e as Error).message)}</div>`
    return
  }
  const sel = $<HTMLSelectElement>('cs-granja')
  sel.innerHTML = '<option value="">Todas las granjas</option>' +
    granjas.map((g) => `<option value="${g.IdGranja}">${esc(nombre(g))}${g.Activa ? '' : ' (inactiva)'}</option>`).join('')
  sel.onchange = () => (sel.value ? cargarGranja(parseInt(sel.value)) : buscarEnTodas())
  const inp = $<HTMLInputElement>('cs-buscar')
  // Con granja escogida filtra mientras escribe; sin granja busca en todas al tocar Buscar (o Enter).
  inp.oninput = () => { if (granjaSel && regs.length) pintarLista() }
  inp.onkeydown = (e) => { if (e.key === 'Enter') buscar() }
  $('cs-btn-buscar').onclick = buscar
}

const textoBuscado = () => ($<HTMLInputElement>('cs-buscar')?.value || '').trim()

function buscar() {
  if (granjaSel) { pintarLista(); return }
  buscarEnTodas()
}

/** Busca el consecutivo exacto en todas las granjas (columna consecutivo indexada). */
async function buscarEnTodas() {
  granjaSel = null
  regs = []
  const q = textoBuscado()
  if (!q) { $('cs-cuerpo').innerHTML = '<div class="adm-msg">Escriba un consecutivo y toque Buscar, o escoja una granja.</div>'; return }
  $('cs-cuerpo').innerHTML = '<div class="adm-msg">Buscando…</div>'
  try {
    const items = await listarTodo<{ granja_id?: number | string; granja_nombre?: string; consecutivo?: string | number; fecha_inspeccion?: string }>(
      LISTAS.INSPECCIONES,
      `$filter=${encodeURIComponent(`fields/consecutivo eq '${q.replace(/'/g, "''")}'`)}&$expand=fields($select=granja_id,granja_nombre,consecutivo,fecha_inspeccion)&$top=999`,
    )
    const m = new Map<number, { nombre: string; n: number; desde: string; hasta: string }>()
    items.forEach((i) => {
      const id = parseInt(String(i.fields?.granja_id)) || 0
      const f = String(i.fields?.fecha_inspeccion ?? '').split('T')[0]
      const g = granjas.find((x) => x.IdGranja === id)
      const x = m.get(id) || { nombre: g ? nombre(g) : String(i.fields?.granja_nombre || 'Granja ' + id), n: 0, desde: f, hasta: f }
      x.n++
      if (f && (!x.desde || f < x.desde)) x.desde = f
      if (f > x.hasta) x.hasta = f
      m.set(id, x)
    })
    if (!m.size) { $('cs-cuerpo').innerHTML = `<div class="adm-msg">No hay pulmones con el consecutivo ${esc(q)} en ninguna granja.</div>`; return }
    $('cs-cuerpo').innerHTML = `<div class="adm-list">${[...m.entries()].sort((a, b) => b[1].hasta.localeCompare(a[1].hasta)).map(([id, x]) => `<div class="adm-row" data-g="${id}">
        <div><div class="t">${esc(x.nombre)} · consecutivo ${esc(q)}</div><div class="s">${x.desde === x.hasta ? esc(x.desde) : esc(x.desde) + ' a ' + esc(x.hasta)}</div></div>
        <span class="adm-tag">${n(x.n)} ${x.n === 1 ? "pulmón" : "pulmones"}</span></div>`).join('')}</div>`
    document.querySelectorAll<HTMLElement>('#cs-cuerpo .adm-row').forEach((el) => {
      el.onclick = async () => {
        const id = parseInt(el.dataset.g!)
        $<HTMLSelectElement>('cs-granja').value = String(id)
        await cargarGranja(id)
        if (regs.some((r) => r.consec === q)) pintarFormulario(q)
      }
    })
  } catch (e) {
    $('cs-cuerpo').innerHTML = `<div class="adm-msg">No se pudo buscar: ${esc((e as Error).message)}</div>`
  }
}

async function cargarGranja(id: number) {
  granjaSel = granjas.find((g) => g.IdGranja === id) || null
  regs = []
  if (!granjaSel) { $('cs-cuerpo').innerHTML = ''; return }
  $('cs-cuerpo').innerHTML = '<div class="adm-msg">Buscando consecutivos…</div>'
  try {
    const items = await listarTodo<{ consecutivo?: string | number; orden?: string | number; fecha_inspeccion?: string }>(
      LISTAS.INSPECCIONES,
      `$filter=${encodeURIComponent(`fields/granja_id eq ${id}`)}&$expand=fields($select=consecutivo,orden,fecha_inspeccion)&$top=999`,
    )
    regs = items.map((i) => ({
      id: i.id,
      consec: String(i.fields?.consecutivo ?? '').trim(),
      orden: parseInt(String(i.fields?.orden)) || 0,
      fecha: String(i.fields?.fecha_inspeccion ?? '').split('T')[0],
    }))
    pintarLista()
  } catch (e) {
    $('cs-cuerpo').innerHTML = `<div class="adm-msg">No se pudieron leer los pulmones: ${esc((e as Error).message)}</div>`
  }
}

function resumen() {
  const m = new Map<string, { n: number; desde: string; hasta: string }>()
  regs.forEach((r) => {
    const x = m.get(r.consec) || { n: 0, desde: r.fecha, hasta: r.fecha }
    x.n++
    if (r.fecha && (!x.desde || r.fecha < x.desde)) x.desde = r.fecha
    if (r.fecha > x.hasta) x.hasta = r.fecha
    m.set(r.consec, x)
  })
  return [...m.entries()].sort((a, b) => b[1].hasta.localeCompare(a[1].hasta) || b[0].localeCompare(a[0], 'es', { numeric: true }))
}

function pintarLista() {
  const todos = resumen()
  if (!todos.length) { $('cs-cuerpo').innerHTML = '<div class="adm-msg">Esta granja no tiene pulmones registrados.</div>'; return }
  const q = textoBuscado().toLowerCase()
  const lista = q ? todos.filter(([c]) => c.toLowerCase().includes(q)) : todos
  if (!lista.length) { $('cs-cuerpo').innerHTML = `<div class="adm-msg">Ningún consecutivo de ${esc(nombre(granjaSel!))} contiene "${esc(q)}".</div>`; return }
  $('cs-cuerpo').innerHTML = `<div class="adm-list">${lista.map(([c, x]) => `<div class="adm-row" data-c="${esc(c)}">
      <div><div class="t">Consecutivo ${esc(c || '(vacío)')}</div><div class="s">${x.desde === x.hasta ? esc(x.desde) : esc(x.desde) + ' a ' + esc(x.hasta)}</div></div>
      <span class="adm-tag">${n(x.n)} ${x.n === 1 ? "pulmón" : "pulmones"}</span></div>`).join('')}</div>`
  document.querySelectorAll<HTMLElement>('#cs-cuerpo .adm-row').forEach((el) => { el.onclick = () => pintarFormulario(el.dataset.c!) })
}

interface Destino { granja: GranjaSP; consec: string }

/** Pulmones que ya existen en el destino (granja + consecutivo). Si es la misma granja, ya están en memoria. */
async function pulmonesDestino(d: Destino): Promise<Reg[]> {
  if (d.granja.IdGranja === granjaSel!.IdGranja) return regs.filter((r) => r.consec === d.consec)
  const filtro = `fields/granja_id eq ${d.granja.IdGranja} and fields/consecutivo eq '${d.consec.replace(/'/g, "''")}'`
  const items = await listarTodo<{ orden?: string | number }>(LISTAS.INSPECCIONES, `$filter=${encodeURIComponent(filtro)}&$expand=fields($select=orden)&$top=999`)
  return items.map((i) => ({ id: i.id, consec: d.consec, orden: parseInt(String(i.fields?.orden)) || 0, fecha: '' }))
}

function pintarFormulario(actual: string) {
  const mios = regs.filter((r) => r.consec === actual)
  const g0 = granjaSel!
  const opciones = granjas.filter((g) => g.Activa || g.IdGranja === g0.IdGranja)
    .map((g) => `<option value="${g.IdGranja}" ${g.IdGranja === g0.IdGranja ? 'selected' : ''}>${esc(nombre(g))}${g.Activa ? '' : ' (inactiva)'}</option>`).join('')
  $('cs-cuerpo').innerHTML = `<div class="adm-form"><h3>${esc(nombre(g0))} · consecutivo ${esc(actual || '(vacío)')}</h3>
    <p style="font-size:13px;color:var(--muted);margin-bottom:10px">${n(mios.length)} ${mios.length === 1 ? 'pulmón' : 'pulmones'} (órdenes ${Math.min(...mios.map((r) => r.orden))} a ${Math.max(...mios.map((r) => r.orden))}). Cambie la granja, el consecutivo o los dos.</p>
    <label class="lbl">Granja</label><select id="cs-ngranja">${opciones}</select>
    <label class="lbl" style="margin-top:10px">Consecutivo</label><input type="text" id="cs-nuevo" inputmode="numeric" autocomplete="off" value="${esc(actual)}">
    <div id="cs-aviso" class="adm-msg" style="text-align:left;padding:10px 0;display:none"></div>
    <div class="adm-actions"><button class="btn-primary" id="cs-aplicar" disabled>Guardar cambio</button><button class="btn-cancel" id="cs-volver">Volver</button></div></div>`
  const inp = $<HTMLInputElement>('cs-nuevo'), selG = $<HTMLSelectElement>('cs-ngranja'), btn = $<HTMLButtonElement>('cs-aplicar'), aviso = $('cs-aviso')
  $('cs-volver').onclick = pintarLista
  let destino: Destino | null = null
  let turno = 0
  const revisar = async () => {
    const yo = ++turno
    btn.disabled = true
    destino = null
    const consec = inp.value.trim()
    const granja = granjas.find((g) => g.IdGranja === parseInt(selG.value))!
    aviso.style.display = 'none'
    if (!consec || (consec === actual && granja.IdGranja === g0.IdGranja)) return
    aviso.style.display = 'block'
    aviso.textContent = 'Revisando…'
    let ya: Reg[]
    let ocupado: { granja_id: number; granja_nombre: string } | null = null
    try {
      // Consecutivo único: no puede quedar en dos granjas. Se ignoran la granja destino y, si el consecutivo
      // no cambia, la de origen (sus pulmones son justamente los que se van a mover).
      const excluir = consec === actual ? [granja.IdGranja, g0.IdGranja] : [granja.IdGranja]
      ;[ya, ocupado] = await Promise.all([pulmonesDestino({ granja, consec }), consecutivoEnOtraGranja(consec, excluir)])
    } catch (e) {
      if (yo === turno) aviso.innerHTML = `<span class="adm-err">No se pudo revisar el destino: ${esc((e as Error).message)}</span>`
      return
    }
    if (yo !== turno) return // la persona siguió escribiendo
    if (ocupado) {
      const g = granjas.find((x) => x.IdGranja === ocupado!.granja_id)
      aviso.innerHTML = `<span class="adm-err">⛔ El consecutivo <b>${esc(consec)}</b> ya está registrado en la granja <b>${esc(g ? nombre(g) : ocupado.granja_nombre)}</b>. Cada consecutivo es único y solo puede pertenecer a una granja. No se puede cambiar.</span>`
      return
    }
    const otraGranja = granja.IdGranja !== g0.IdGranja
    const que = otraGranja ? `la granja <b>${esc(nombre(granja))}</b>, consecutivo <b>${esc(consec)}</b>` : `el consecutivo <b>${esc(consec)}</b>`
    if (ya.length) {
      const set = new Set(ya.map((r) => r.orden))
      const choques = [...new Set(mios.filter((r) => set.has(r.orden)).map((r) => r.orden))].sort((a, b) => a - b)
      if (choques.length) {
        aviso.innerHTML = `<span class="adm-err">⛔ En ${que} ya hay ${n(ya.length)} pulmones y se repetirían ${choques.length} número(s) de orden: ${choques.slice(0, 15).join(', ')}${choques.length > 15 ? '…' : ''}. No se puede cambiar.</span>`
        return
      }
      aviso.innerHTML = `⚠️ En ${que} ya hay ${n(ya.length)} pulmones. Los ${n(mios.length)} pulmones se <b>unirán</b> ahí (no se repite ningún orden).`
    } else {
      aviso.innerHTML = `Se pasarán <b>${n(mios.length)}</b> pulmones a ${que}.`
    }
    aviso.innerHTML += '<br><span style="font-size:12px">También se actualiza el Título de cada registro (granja-consecutivo-orden).</span>'
    destino = { granja, consec }
    btn.disabled = false
  }
  let espera: ReturnType<typeof setTimeout>
  inp.oninput = () => { btn.disabled = true; clearTimeout(espera); espera = setTimeout(revisar, 400) }
  selG.onchange = revisar
  inp.focus()
  btn.onclick = () => { if (destino) aplicar(actual, destino, mios) }
}

/** Título del registro, igual que lo arma la captura: granja-consecutivo-orden. */
const tituloDe = (granja: string, consec: string, orden: number) => `${granja}-${consec}-${orden}`

async function aplicar(actual: string, d: Destino, mios: Reg[]) {
  const g0 = granjaSel!
  const cambioGranja = d.granja.IdGranja !== g0.IdGranja
  const desc = `${nombre(g0)} · ${actual}  →  ${nombre(d.granja)} · ${d.consec}`
  if (!confirm(`¿Pasar ${mios.length} pulmones de\n${desc}?`)) return
  const btn = $<HTMLButtonElement>('cs-aplicar'), aviso = $('cs-aviso')
  btn.disabled = true
  $<HTMLButtonElement>('cs-volver').disabled = true
  $<HTMLInputElement>('cs-nuevo').disabled = true
  $<HTMLSelectElement>('cs-ngranja').disabled = true
  const campos = (x: Reg): Record<string, unknown> => ({
    consecutivo: d.consec,
    Title: tituloDe(d.granja.Title, d.consec, x.orden),
    ...(cambioGranja ? { granja_id: d.granja.IdGranja, granja_nombre: d.granja.Title } : {}),
  })
  try {
    const r = await actualizarEnBloque(LISTAS.INSPECCIONES, mios.map((x) => ({ id: x.id, fields: campos(x) })),
      (ok, total) => { aviso.textContent = `Cambiando… ${n(ok)} de ${n(total)}` })
    renombrarEnEsteEquipo(g0.IdGranja, actual, d)
    showToast(r.fallos ? `Se cambiaron ${r.ok} pulmones; ${r.fallos} fallaron. Vuelva a abrir el consecutivo ${actual} para terminar.` : `✓ ${r.ok} pulmones pasaron a ${nombre(d.granja)} · ${d.consec}`, r.fallos ? 'warn' : 'ok', 7000)
  } catch (e) {
    showToast('No se pudo terminar el cambio: ' + (e as Error).message + '. Vuelva a abrir el consecutivo para revisar.', 'err', 8000)
  }
  // Se queda en la granja de origen para ver lo que falte (si todo pasó, el consecutivo ya no aparece).
  await cargarGranja(g0.IdGranja)
}

/** En ESTE equipo: pendientes sin subir, captura en curso y memorias de orden pasan al destino nuevo. */
function renombrarEnEsteEquipo(gId: number, viejo: string, d: Destino) {
  const es = (g: unknown, c: unknown) => Number(g) === gId && String(c).trim() === viejo
  try {
    const q = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]') as { fields: Record<string, unknown> }[]
    let cambio = false
    q.forEach((it) => {
      if (it.fields && es(it.fields.granja_id, it.fields.consecutivo)) {
        Object.assign(it.fields, { consecutivo: d.consec, granja_id: d.granja.IdGranja, granja_nombre: d.granja.Title, Title: tituloDe(d.granja.Title, d.consec, Number(it.fields.orden) || 0) })
        cambio = true
      }
    })
    if (cambio) localStorage.setItem(QUEUE_KEY, JSON.stringify(q))
    for (const k of ['insp_pulmones_orden_cache', 'insp_pulmones_ultimo_local']) {
      const c = JSON.parse(localStorage.getItem(k) || '{}') as Record<string, unknown>
      if (`${gId}|${viejo}` in c) { delete c[`${gId}|${viejo}`]; localStorage.setItem(k, JSON.stringify(c)) }
    }
    const s = JSON.parse(localStorage.getItem('insp_pulmones_sesion_activa') || 'null') as { gId: number; gN: string; consec: string } | null
    if (s && es(s.gId, s.consec)) {
      Object.assign(s, { gId: d.granja.IdGranja, gN: d.granja.Title, consec: d.consec })
      localStorage.setItem('insp_pulmones_sesion_activa', JSON.stringify(s))
    }
    if (estado.sesion && es(estado.sesion.gId, estado.sesion.consec)) Object.assign(estado.sesion, { gId: d.granja.IdGranja, gN: d.granja.Title, consec: d.consec })
  } catch { /* copia local dañada: no afecta lo que ya quedó en SharePoint */ }
}
