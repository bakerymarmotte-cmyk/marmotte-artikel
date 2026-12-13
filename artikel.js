import { db } from "./firebase-config.js";
import {
  addDoc, collection, doc, updateDoc, deleteDoc, setDoc, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { deklaration } from "./rezeptberechnung.js";
import { chf, parseChf, toInput, esc } from "./geld.js";
import { ALLERGENE, ABTEILUNGEN, EINHEITEN, FORMEN, LAGERHINWEISE, HINWEISE, abteilungLabel } from "./stammdaten.js";
import { preislisteHtml, artikelblaetterHtml } from "./drucken.js";
import { unterVon } from "./unterkategorien.js";
import { toast, openModal, closeModal } from "./ui.js";

// Artikel-Liste, Detailansicht und (für den Admin) Bearbeiten
export function initArtikel(session) {
  const isAdmin = session.profile.role === "admin";
  let artikel = [];
  let kategorien = [];
  // Nur für den Admin geladen: Rezepte, Zutaten, Lieferanten und Einkaufsdaten (artikelEinkauf/<artikelId>)
  let rezepte = [];
  let zutaten = [];
  let lieferanten = [];
  let einkauf = {};
  let offen = null;      // Artikel in der Detailansicht
  let bearbeite = null;  // Artikel im Bearbeiten-Formular (null = neu)
  const offeneGruppen = new Set(); // aufgeklappte (Unter-)Kategorien

  const listEl = document.getElementById("artikel-list");
  const sucheEl = document.getElementById("suche");
  const katFilterEl = document.getElementById("filter-kategorie");
  const abtFilterEl = document.getElementById("filter-abteilung");
  const inaktivEl = document.getElementById("zeige-inaktive");
  const saisonEl = document.getElementById("nur-saison");
  const ukFilterEl = document.getElementById("filter-unterkategorie");
  const sortEl = document.getElementById("sortierung");

  // Sortierung innerhalb einer (Unter-)Kategorie: nach Art.-Nr. (Standard) oder alphabetisch.
  // Die Wahl wird pro Gerät gemerkt.
  try { const s = localStorage.getItem("artikel-sortierung"); if (s === "nr" || s === "name") sortEl.value = s; } catch { /* egal */ }
  sortEl.addEventListener("change", () => {
    try { localStorage.setItem("artikel-sortierung", sortEl.value); } catch { /* egal */ }
    render();
  });

  abtFilterEl.innerHTML = '<option value="">Alle Abteilungen</option>' +
    ABTEILUNGEN.map((a) => `<option value="${a.key}">${esc(a.label)}</option>`).join("");
  // Abteilungs-Konten sehen zuerst ihre eigenen Artikel
  if (session.profile.abteilung) abtFilterEl.value = session.profile.abteilung;

  [sucheEl, abtFilterEl, inaktivEl, saisonEl, ukFilterEl].forEach((el) => el.addEventListener("input", render));
  katFilterEl.addEventListener("input", () => { fuelleUnterFilter(); render(); });

  // Zweite Filterstufe: nur sichtbar, wenn die gewählte Kategorie Unterkategorien hat
  function fuelleUnterFilter() {
    const unter = unterVon(kategorien.find((k) => k.id === katFilterEl.value));
    const aktuell = ukFilterEl.value;
    ukFilterEl.style.display = unter.length ? "" : "none";
    ukFilterEl.innerHTML = '<option value="">Alle Unterkategorien</option>' +
      unter.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join("");
    ukFilterEl.value = unter.some((u) => u.id === aktuell) ? aktuell : "";
  }

  // ---------- Hilfen ----------
  const rezeptName = (id) => rezepte.find((r) => r.id === id)?.name || "";
  const lieferantName = (id) => lieferanten.find((l) => l.id === id)?.name || "";
  function herkunftText(a) {
    if (a.eingekauft) {
      const l = isAdmin ? lieferantName(einkauf[a.id]?.lieferantId) : "";
      return `Eingekauft${l ? ` bei ${esc(l)}` : ""}`;
    }
    if (a.rezeptId) return `Eigene Herstellung${isAdmin && rezeptName(a.rezeptId) ? ` · Rezept «${esc(rezeptName(a.rezeptId))}»` : " (nach Rezept)"}`;
    return "Eigene Herstellung";
  }
  // Marge = Verkaufspreis − Einkaufspreis (Preise wie erfasst, ohne MWST-Berücksichtigung)
  function margeText(laden, tearoom, ek) {
    if (ek == null) return "";
    const teil = (name, vp) => (vp != null && vp > 0 ? `${name} ${chf(vp - ek)} (${Math.round((vp - ek) / vp * 100)} %)` : "");
    return [teil("Laden", laden), teil("Tea Room", tearoom)].filter(Boolean).join(" · ");
  }
  const katName = (a) => kategorien.find((k) => k.id === a.kategorieId)?.name || a.kategorieName || "Ohne Kategorie";
  const mengeText = (a) => (a.menge != null ? `${String(a.menge).replace(".", ",")} ${a.einheit || ""}`.trim() : "");
  const haltText = (a) => (a.haltbarkeitTage != null ? `${a.haltbarkeitTage} ${a.haltbarkeitTage === 1 ? "Tag" : "Tage"} haltbar` : "");
  const allergenListe = (a, stufe) => ALLERGENE.filter((x) => a.allergene?.[x.key] === stufe);
  const preis = (r) => (r != null ? chf(r) : "–");
  // Position einer Kategorie in der (nach Nummernbereich sortierten) Kategorienliste; unbekannte zuletzt
  const katRang = (name) => { const i = kategorien.findIndex((k) => k.name === name); return i < 0 ? Infinity : i; };
  // Unterkategorie eines Artikels (Objekt) und ihre Position innerhalb der Kategorie
  const unterVonArtikel = (a) => (kategorien.find((k) => k.id === a.kategorieId)?.unterkategorien || []).find((u) => u.id === a.unterkategorieId) || null;
  const unterName = (a) => unterVonArtikel(a)?.name || "";
  const unterRang = (a) => {
    const kat = kategorien.find((k) => k.id === a.kategorieId);
    const i = unterVon(kat).findIndex((u) => u.id === a.unterkategorieId);
    return i < 0 ? -1 : i; // ohne Unterkategorie zuerst
  };
  // Art.-Nr. als Zahl vergleichen (1002 vor 1010); Artikel ohne Nummer zuletzt
  const nrWert = (a) => { const n = Number(a.artikelnummer); return a.artikelnummer && Number.isFinite(n) ? n : Infinity; };
  const nachNr = (x, y) => nrWert(x) - nrWert(y) ||
    String(x.artikelnummer || "").localeCompare(String(y.artikelnummer || ""), "de", { numeric: true }) ||
    x.name.localeCompare(y.name, "de");
  const nachName = (x, y) => x.name.localeCompare(y.name, "de", { numeric: true });

  // ---------- Liste ----------
  function gefiltert() {
    const q = sucheEl.value.trim().toLowerCase();
    return artikel.filter((a) =>
      (!isAdmin || inaktivEl.checked || a.active !== false) &&
      (!saisonEl.checked || a.saison === true) &&
      (!katFilterEl.value || a.kategorieId === katFilterEl.value) &&
      (!ukFilterEl.value || a.unterkategorieId === ukFilterEl.value) &&
      (!abtFilterEl.value || (a.abteilungen || []).includes(abtFilterEl.value)) &&
      (!q || a.name.toLowerCase().includes(q) || (a.artikelnummer || "").toLowerCase().includes(q) || (a.form || "").toLowerCase().includes(q) || (a.zutaten || "").toLowerCase().includes(q))
    );
  }

  function render() {
    const rows = gefiltert();
    document.getElementById("artikel-anzahl").textContent =
      `${rows.length} ${rows.length === 1 ? "Artikel" : "Artikel"}`;
    if (!artikel.length) {
      listEl.innerHTML = `<p class="hint-text">Noch keine Artikel erfasst.${isAdmin && !kategorien.length ? " Lege zuerst unter «Kategorien» die Kategorien an." : ""}</p>`;
      return;
    }
    if (!rows.length) { listEl.innerHTML = '<p class="hint-text">Keine Artikel gefunden.</p>'; return; }

    // Nach Kategorie gruppieren (Reihenfolge wie die Kategorienliste, «Ohne Kategorie» zuletzt)
    const gruppen = new Map();
    const sortiert = [...rows].sort((x, y) => (x.active === false) - (y.active === false));
    for (const a of sortiert) {
      const name = katName(a);
      if (!gruppen.has(name)) gruppen.set(name, []);
      gruppen.get(name).push(a);
    }
    const namen = [...gruppen.keys()].sort((x, y) => katRang(x) - katRang(y) || x.localeCompare(y, "de"));

    // Kategorien und Unterkategorien sind zuklappbar. Bei Suche oder Filter ist alles offen.
    const alleOffen = !!(sucheEl.value.trim() || katFilterEl.value || ukFilterEl.value || saisonEl.checked);
    const offenAttr = (key) => (alleOffen || offeneGruppen.has(key) ? " open" : "");
    const artikelHtml = (a) => {
      const sub = [a.artikelnummer ? `Nr. ${a.artikelnummer}` : "", a.form || "", mengeText(a), haltText(a)].filter(Boolean).join(" · ");
      const enth = allergenListe(a, "enthalten").map((x) => x.kurz);
      return `
        <button class="art-item ${a.active === false ? "is-inactive" : ""}" data-id="${a.id}" type="button">
          <div class="ai-main">
            <div class="ai-name">${esc(a.name)}${a.saison ? ' <span class="tag-saison">Saison</span>' : ""}${a.active === false ? ' <span class="tag-aus">nicht im Verkauf</span>' : ""}</div>
            ${sub ? `<div class="ai-sub">${esc(sub)}</div>` : ""}
            ${enth.length ? `<div class="ai-allerg">${esc(enth.join(" · "))}</div>` : ""}
          </div>
          <div class="ai-preise">
            ${a.preisLaden != null ? `<div><span class="ai-pl">Laden</span> <span class="mono">${chf(a.preisLaden)}</span></div>` : ""}
            ${a.preisTearoom != null ? `<div><span class="ai-pl">Tea Room</span> <span class="mono">${chf(a.preisTearoom)}</span></div>` : ""}
          </div>
        </button>`;
    };
    const anzahl = (n) => `<span class="kg-anzahl">${n}</span>`;

    listEl.innerHTML = namen.map((name) => {
      // Innerhalb der Kategorie nach Unterkategorie ordnen und gruppieren
      const reihe = sortEl.value === "name" ? nachName : nachNr;
      const liste = [...gruppen.get(name)].sort((x, y) => unterRang(x) - unterRang(y) || reihe(x, y));
      const ukGruppen = [];
      for (const a of liste) {
        const hatUnter = unterVon(kategorien.find((k) => k.id === a.kategorieId)).length > 0;
        const uk = unterName(a) || (hatUnter ? "Ohne Unterkategorie" : "");
        const letzte = ukGruppen[ukGruppen.length - 1];
        if (letzte && letzte.name === uk) letzte.artikel.push(a);
        else ukGruppen.push({ name: uk, artikel: [a] });
      }
      const beschr = kategorien.find((k) => k.name === name)?.beschreibung;
      const inhalt = ukGruppen.map((g) => g.name
        ? `<details class="uk-gruppe" data-gruppe="${esc(name + "›" + g.name)}"${offenAttr(name + "›" + g.name)}>
             <summary><span class="kg-name">${esc(g.name)}</span>${anzahl(g.artikel.length)}</summary>
             ${g.artikel.map(artikelHtml).join("")}
           </details>`
        : g.artikel.map(artikelHtml).join("")).join("");
      return `
      <details class="kat-gruppe" data-gruppe="${esc(name)}"${offenAttr(name)}>
        <summary><span class="kg-name">${esc(name)}</span>${anzahl(liste.length)}</summary>
        ${beschr ? `<p class="kat-beschr">${esc(beschr)}</p>` : ""}
        ${inhalt}
      </details>`;
    }).join("");
  }

  // Offene Gruppen merken (bleiben bei Live-Aktualisierungen offen; beim Neustart alles zu)
  listEl.addEventListener("toggle", (e) => {
    const d = e.target;
    if (!d.matches?.("details[data-gruppe]")) return;
    if (sucheEl.value.trim() || katFilterEl.value || ukFilterEl.value || saisonEl.checked) return; // Filter: alles offen
    if (d.open) offeneGruppen.add(d.dataset.gruppe); else offeneGruppen.delete(d.dataset.gruppe);
  }, true);

  listEl.addEventListener("click", (e) => {
    const b = e.target.closest(".art-item");
    if (b) zeigeDetail(artikel.find((a) => a.id === b.dataset.id));
  });

  // ---------- Detail ----------
  function zeigeDetail(a) {
    if (!a) return;
    offen = a;
    const enth = allergenListe(a, "enthalten");
    const spur = allergenListe(a, "spuren");
    const zeile = (label, wert) => (wert ? `<span>${label}</span><span>${wert}</span>` : "");
    document.getElementById("detail-body").innerHTML = `
      <div class="detail-head">
        <div class="m-tint m-tint-indigo"><i data-icon="package"></i></div>
        <div>
          <h3>${esc(a.name)}</h3>
          <div class="li-sub">${a.artikelnummer ? `Nr. ${esc(a.artikelnummer)} · ` : ""}${esc(katName(a))}${unterName(a) ? ` › ${esc(unterName(a))}` : ""}${a.saison ? " · Saisonartikel" : ""}${a.active === false ? " · nicht im Verkauf" : ""}</div>
        </div>
      </div>
      <div class="preis-boxen">
        <div class="preis-box"><span>Preis Laden</span><strong class="mono">${preis(a.preisLaden)}</strong></div>
        <div class="preis-box"><span>Preis Tea Room</span><strong class="mono">${preis(a.preisTearoom)}</strong></div>
      </div>
      <div class="detail-grid">
        ${zeile("Form", esc(a.form || ""))}
        ${zeile("Menge", esc(mengeText(a)))}
        ${zeile("Haltbarkeit", a.haltbarkeitTage != null ? `${a.haltbarkeitTage} ${a.haltbarkeitTage === 1 ? "Tag" : "Tage"}` : "")}
        ${zeile("Lagerung", esc(a.lagerung || ""))}
        ${zeile("Abteilungen", esc((a.abteilungen || []).map(abteilungLabel).join(", ")))}
        ${zeile("Herkunft", herkunftText(a))}
        ${isAdmin && a.eingekauft && einkauf[a.id]?.preis != null ? zeile("Einkaufspreis", `<span class="mono">${chf(einkauf[a.id].preis)}</span>`) : ""}
        ${isAdmin && a.eingekauft ? zeile("Marge", esc(margeText(a.preisLaden, a.preisTearoom, einkauf[a.id]?.preis))) : ""}
      </div>
      <div class="detail-block">
        <div class="db-title">Zutaten${a.rezeptId ? ' <span class="aus-rezept">aus dem Rezept</span>' : ""}</div>
        <p class="zutaten-text">${a.zutaten ? esc(a.zutaten) : '<span class="hint-text">Keine Zutaten erfasst.</span>'}</p>
      </div>
      <div class="detail-block">
        <div class="db-title">Allergene</div>
        ${enth.length ? `<div class="allerg-line"><span class="al-label">Enthält</span><div class="badge-row">${enth.map((x) => `<span class="al-badge al-enth">${esc(x.label)}</span>`).join("")}</div></div>` : ""}
        ${spur.length ? `<div class="allerg-line"><span class="al-label">Kann Spuren enthalten</span><div class="badge-row">${spur.map((x) => `<span class="al-badge al-spur">${esc(x.label)}</span>`).join("")}</div></div>` : ""}
        ${!enth.length && !spur.length ? '<p class="hint-text" style="margin:0;">Keine Allergene erfasst.</p>' : ""}
      </div>
      <div class="detail-block">
        <div class="db-title">Nützliche Hinweise</div>
        <div class="hinweis-liste">${HINWEISE.map((h) => `<span class="hw ${a.hinweise?.[h.key] ? "hw-ja" : ""}">${esc(h.label)}: <strong>${a.hinweise?.[h.key] ? "Ja" : "Nein"}</strong></span>`).join("")}</div>
      </div>
      ${a.updatedBy ? `<p class="hint-text" style="margin:14px 0 0;">Zuletzt bearbeitet von ${esc(a.updatedBy)}${a.updatedAt?.toDate ? ` am ${a.updatedAt.toDate().toLocaleDateString("de-CH")}` : ""}</p>` : ""}`;
    openModal("detail-modal");
  }
  document.getElementById("detail-close").addEventListener("click", () => closeModal("detail-modal"));

  function fuelleKategorieFilter() {
    const aktuell = katFilterEl.value;
    katFilterEl.innerHTML = '<option value="">Alle Kategorien</option>' +
      kategorien.map((k) => `<option value="${k.id}">${esc(k.name)}</option>`).join("");
    katFilterEl.value = kategorien.some((k) => k.id === aktuell) ? aktuell : "";
    fuelleUnterFilter();
  }

  // ---------- Drucken (alle) ----------
  // Gedruckt wird, was gerade gefiltert ist – aber nur Artikel, die im Verkauf sind
  const druckWahl = { art: "preisliste", preise: "beide" };
  const druckRows = () => gefiltert().filter((a) => a.active !== false);
  function filterText() {
    const teile = [
      abtFilterEl.value ? abteilungLabel(abtFilterEl.value) : "Alle Abteilungen",
      katFilterEl.value ? kategorien.find((k) => k.id === katFilterEl.value)?.name : "Alle Kategorien",
    ];
    if (saisonEl.checked) teile.push("nur Saisonartikel");
    if (sucheEl.value.trim()) teile.push(`Suche «${sucheEl.value.trim()}»`);
    return teile.join(" · ");
  }
  function druckInfo() {
    const n = druckRows().length;
    document.getElementById("print-preise-feld").style.display = druckWahl.art === "preisliste" ? "" : "none";
    document.getElementById("print-info").textContent =
      `${n} Artikel im Verkauf (${filterText()}).` +
      (druckWahl.art === "blaetter" ? ` Das ergibt ${n} ${n === 1 ? "Seite" : "Seiten"}.` : "") +
      " Die Auswahl richtet sich nach den Filtern in der Liste.";
  }
  [["print-art", "art"], ["print-preise", "preise"]].forEach(([id, key]) =>
    document.getElementById(id).addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      druckWahl[key] = b.dataset.wert;
      b.parentElement.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
      druckInfo();
    })
  );
  document.getElementById("drucken-btn").addEventListener("click", () => { druckInfo(); openModal("print-modal"); });
  document.getElementById("print-cancel").addEventListener("click", () => closeModal("print-modal"));
  document.getElementById("print-ok").addEventListener("click", () => {
    const rows = druckRows();
    if (!rows.length) { toast("Keine Artikel zum Drucken"); return; }
    const hilfen = { katName, katRang, unterName, unterRang, mengeText, filterText: filterText(), preise: druckWahl.preise };
    const area = document.getElementById("print-area");
    area.className = druckWahl.art === "preisliste" ? "druck-preisliste" : "druck-blaetter";
    area.innerHTML = druckWahl.art === "preisliste" ? preislisteHtml(rows, hilfen) : artikelblaetterHtml(rows, hilfen);
    closeModal("print-modal");
    setTimeout(() => window.print(), 100);
  });

  if (!isAdmin) {
    return {
      setArtikel(list) { artikel = list; render(); },
      setKategorien(list) { kategorien = list; fuelleKategorieFilter(); render(); },
    };
  }

  // ---------- Bearbeiten (nur Admin) ----------
  const f = (id) => document.getElementById(id);
  f("a-lagerung").innerHTML = '<option value="">– kein Hinweis –</option>' +
    LAGERHINWEISE.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("") +
    '<option value="__eigen">Eigener Text …</option>';
  f("a-lagerung").addEventListener("change", () => {
    const eigen = f("a-lagerung").value === "__eigen";
    f("a-lagerung-eigen").style.display = eigen ? "" : "none";
    if (eigen) f("a-lagerung-eigen").focus();
  });
  f("a-einheit").innerHTML = EINHEITEN.map((e) => `<option value="${e}">${e}</option>`).join("");
  f("a-form").innerHTML = '<option value="">– keine –</option>' +
    FORMEN.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("") +
    '<option value="__eigen">Eigener Text …</option>';
  f("a-form").addEventListener("change", () => {
    const eigen = f("a-form").value === "__eigen";
    f("a-form-eigen").style.display = eigen ? "" : "none";
    if (eigen) f("a-form-eigen").focus();
  });
  f("a-abteilungen").innerHTML = ABTEILUNGEN.map((a) => `
    <label class="chip-check"><input type="checkbox" value="${a.key}"><span>${esc(a.label)}</span></label>`).join("");
  f("a-allergene").innerHTML = ALLERGENE.map((x) => `
    <div class="allergen-row" data-key="${x.key}">
      <span class="ar-label">${esc(x.label)}</span>
      <div class="seg">
        <button type="button" data-stufe="">Nein</button>
        <button type="button" data-stufe="spuren">Spuren</button>
        <button type="button" data-stufe="enthalten">Enthält</button>
      </div>
    </div>`).join("");
  f("a-hinweise").innerHTML = HINWEISE.map((h) => `
    <div class="allergen-row hinweis-row" data-key="${h.key}">
      <span class="ar-label">${esc(h.label)}</span>
      <div class="seg">
        <button type="button" data-ja="0">Nein</button>
        <button type="button" data-ja="1">Ja</button>
      </div>
    </div>`).join("");
  function setzeHinweis(key, ja) {
    const row = f("a-hinweise").querySelector(`[data-key="${key}"]`);
    row.dataset.ja = ja ? "1" : "0";
    row.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x.dataset.ja === row.dataset.ja));
  }
  f("a-hinweise").addEventListener("click", (e) => {
    const b = e.target.closest(".seg button");
    if (!b) return;
    const key = b.closest(".hinweis-row").dataset.key;
    const ja = b.dataset.ja === "1";
    setzeHinweis(key, ja);
    // Logisch zusammenhängende Angaben gleich mitsetzen
    if (ja && key === "vegan") { setzeHinweis("vegetarisch", true); setzeHinweis("schweinefett", false); }
    if (ja && key === "vegetarisch") setzeHinweis("schweinefett", false);
    if (ja && key === "schweinefett") { setzeHinweis("vegetarisch", false); setzeHinweis("vegan", false); }
    if (!ja && key === "vegetarisch") setzeHinweis("vegan", false);
  });
  f("a-allergene").addEventListener("click", (e) => {
    const b = e.target.closest(".seg button");
    if (!b) return;
    b.parentElement.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    b.closest(".allergen-row").dataset.stufe = b.dataset.stufe;
  });
  function setzeAllergen(key, stufe) {
    const row = f("a-allergene").querySelector(`[data-key="${key}"]`);
    row.dataset.stufe = stufe || "";
    row.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x.dataset.stufe === (stufe || "")));
  }

  // ---------- Herkunft: eigene Herstellung (mit/ohne Rezept) oder eingekauft ----------
  let herkunft = "eigen";
  function setzeHerkunft(wert) {
    herkunft = wert;
    f("a-herkunft").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.wert === wert));
    f("a-rezept-feld").style.display = wert === "eigen" ? "" : "none";
    f("a-einkauf-feld").style.display = wert === "eingekauft" ? "" : "none";
    rezeptAnwenden();
    margeZeigen();
  }
  f("a-herkunft").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setzeHerkunft(b.dataset.wert); });

  function fuelleRezeptAuswahl(aktuell) {
    const wahl = rezepte.filter((r) => r.active !== false || r.id === aktuell);
    f("a-rezept").innerHTML = '<option value="">– ohne Rezept (Angaben von Hand) –</option>' +
      wahl.map((r) => `<option value="${r.id}">${esc(r.name)}${r.active === false ? " (inaktiv)" : ""}</option>`).join("");
    f("a-rezept").value = wahl.some((r) => r.id === aktuell) ? aktuell : "";
  }
  function fuelleLieferantAuswahl(aktuell) {
    const wahl = lieferanten.filter((l) => l.active !== false || l.id === aktuell);
    f("a-lieferant").innerHTML = '<option value="">– kein Lieferant –</option>' +
      wahl.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join("");
    f("a-lieferant").value = wahl.some((l) => l.id === aktuell) ? aktuell : "";
  }
  const gewaehltesRezept = () => (herkunft === "eigen" ? f("a-rezept").value : "");
  // Mit Rezept: Zutaten, Allergene und Hinweise kommen aus dem Rezept und sind gesperrt
  let handWerte = null; // Eingaben von Hand, damit sie beim Wechsel zurück nicht verloren gehen
  function rezeptAnwenden() {
    const rid = gewaehltesRezept();
    const info = f("a-rezept-info");
    const sperren = !!rid;
    if (sperren && !handWerte) {
      handWerte = { zutaten: f("a-zutaten").value, allergene: leseAllergene(), hinweise: leseHinweise() };
    }
    if (!sperren && handWerte) {
      f("a-zutaten").value = handWerte.zutaten;
      ALLERGENE.forEach((x) => setzeAllergen(x.key, handWerte.allergene[x.key]));
      HINWEISE.forEach((h) => setzeHinweis(h.key, handWerte.hinweise[h.key] === true));
      handWerte = null;
    }
    f("a-zutaten").readOnly = sperren;
    f("a-allergene").classList.toggle("gesperrt", sperren);
    f("a-hinweise").classList.toggle("gesperrt", sperren);
    if (!sperren) { info.innerHTML = ""; return; }
    const d = deklaration(rid, rezepte, zutaten);
    if (d.fehler) { info.innerHTML = `<p class="error-text" style="margin:6px 0 0;">${esc(d.fehler)}</p>`; return; }
    f("a-zutaten").value = d.zutaten;
    ALLERGENE.forEach((x) => setzeAllergen(x.key, d.allergene[x.key]));
    HINWEISE.forEach((h) => setzeHinweis(h.key, d.hinweise[h.key] === true));
    info.innerHTML = '<p class="hint-text" style="margin:6px 0 0;">Zutaten, Allergene und Hinweise kommen aus dem Rezept und werden bei Änderungen am Rezept oder an den Zutaten automatisch nachgeführt.</p>' +
      d.warnungen.map((w) => `<p class="warn-text">${esc(w)}</p>`).join("");
  }
  f("a-rezept").addEventListener("change", rezeptAnwenden);
  function margeZeigen() {
    const ek = parseChf(f("a-einkaufspreis").value);
    const vl = parseChf(f("a-preis-laden").value);
    const vt = parseChf(f("a-preis-tearoom").value);
    const t = herkunft === "eingekauft" && ek != null && !Number.isNaN(ek)
      ? margeText(Number.isNaN(vl) ? null : vl, Number.isNaN(vt) ? null : vt, ek) : "";
    f("a-marge").textContent = t ? `Marge: ${t} – ohne MWST gerechnet` : "";
  }
  ["a-einkaufspreis", "a-preis-laden", "a-preis-tearoom"].forEach((id) => f(id).addEventListener("input", margeZeigen));
  function leseAllergene() {
    const o = {};
    f("a-allergene").querySelectorAll(".allergen-row").forEach((r) => { if (r.dataset.stufe) o[r.dataset.key] = r.dataset.stufe; });
    return o;
  }
  function leseHinweise() {
    const o = {};
    f("a-hinweise").querySelectorAll(".hinweis-row").forEach((r) => { o[r.dataset.key] = r.dataset.ja === "1"; });
    return o;
  }

  // ---------- Art.-Nr. aus dem Bereich der Kategorie ----------
  let autoNr = null; // zuletzt automatisch vorgeschlagene Nummer
  const kategorieVon = (id) => kategorien.find((k) => k.id === id);
  function ersteFreieNr(kat, ausser) {
    if (!kat || kat.nrVon == null) return null;
    const belegt = new Set(artikel.filter((a) => a.id !== ausser).map((a) => a.artikelnummer).filter(Boolean));
    for (let n = kat.nrVon; n <= kat.nrBis; n++) if (!belegt.has(String(n))) return String(n);
    return null; // Bereich voll
  }
  // Massgebender Nummernbereich: die gewählte Unterkategorie, sonst die Kategorie (wenn sie keine Unterkategorien hat)
  function aktuellerBereich() {
    const kat = kategorieVon(f("a-kategorie").value);
    if (!kat) return null;
    if (unterVon(kat).length) {
      const u = kat.unterkategorien.find((x) => x.id === f("a-unterkategorie").value);
      return u?.nrVon != null ? { name: `${kat.name} › ${u.name}`, nrVon: u.nrVon, nrBis: u.nrBis } : null;
    }
    return kat.nrVon != null ? { name: kat.name, nrVon: kat.nrVon, nrBis: kat.nrBis } : null;
  }
  function zeigeBereich() {
    const b = aktuellerBereich();
    f("a-nummer").placeholder = b ? `${b.nrVon}–${b.nrBis}` : "z.B. 1001";
  }
  function nummerVorschlagen() {
    zeigeBereich();
    // Nur ausfüllen, wenn das Feld leer ist oder die Nummer vorher automatisch kam
    const aktuell = f("a-nummer").value.trim();
    if (aktuell && aktuell !== autoNr) return;
    const b = aktuellerBereich();
    const frei = ersteFreieNr(b, bearbeite?.id);
    if (b && !frei) toast(`Der Nummernbereich von «${b.name}» ist voll`);
    f("a-nummer").value = frei || "";
    autoNr = frei;
  }
  function fuelleUnterAuswahl(aktuell) {
    const unter = unterVon(kategorieVon(f("a-kategorie").value));
    f("a-unter-feld").style.display = unter.length ? "" : "none";
    f("a-unterkategorie").innerHTML = '<option value="">Bitte wählen</option>' +
      unter.map((u) => `<option value="${u.id}">${esc(u.name)}${u.nrVon != null ? ` (${u.nrVon}–${u.nrBis})` : ""}</option>`).join("");
    f("a-unterkategorie").value = unter.some((u) => u.id === aktuell) ? aktuell : "";
  }
  f("a-kategorie").addEventListener("change", () => { fuelleUnterAuswahl(null); nummerVorschlagen(); });
  f("a-unterkategorie").addEventListener("change", nummerVorschlagen);

  // a = Artikel zum Bearbeiten (null = neu). kopie = true: neuer Artikel mit den Angaben von a
  function oeffneFormular(a, kopie = false) {
    bearbeite = kopie ? null : (a || null);
    f("edit-title").textContent = kopie ? "Artikel duplizieren" : a ? "Artikel bearbeiten" : "Neuer Artikel";
    f("edit-error").textContent = "";
    fuelleKategorieAuswahl(a?.kategorieId);
    f("a-name").value = a ? (kopie ? `${a.name} (Kopie)` : a.name) : "";
    f("a-nummer").value = kopie ? "" : (a?.artikelnummer || "");
    autoNr = null;
    fuelleUnterAuswahl(a?.unterkategorieId);
    zeigeBereich();
    if (kopie) nummerVorschlagen(); // nächste freie Nummer im gleichen Bereich
    const lager = a?.lagerung || "";
    const ausListe = !lager || LAGERHINWEISE.includes(lager);
    f("a-lagerung").value = ausListe ? lager : "__eigen";
    f("a-lagerung-eigen").value = ausListe ? "" : lager;
    f("a-lagerung-eigen").style.display = ausListe ? "none" : "";
    f("a-preis-laden").value = toInput(a?.preisLaden);
    f("a-preis-tearoom").value = toInput(a?.preisTearoom);
    f("a-menge").value = a?.menge != null ? String(a.menge) : "";
    f("a-einheit").value = a?.einheit || "g";
    f("a-haltbarkeit").value = a?.haltbarkeitTage ?? "";
    const form = a?.form || "";
    const formAusListe = !form || FORMEN.includes(form);
    f("a-form").value = formAusListe ? form : "__eigen";
    f("a-form-eigen").value = formAusListe ? "" : form;
    f("a-form-eigen").style.display = formAusListe ? "none" : "";
    f("a-saison").checked = a?.saison === true;
    f("a-zutaten").value = a?.zutaten || "";
    f("a-abteilungen").querySelectorAll("input").forEach((i) => { i.checked = (a?.abteilungen || []).includes(i.value); });
    ALLERGENE.forEach((x) => setzeAllergen(x.key, a?.allergene?.[x.key]));
    HINWEISE.forEach((h) => setzeHinweis(h.key, a?.hinweise?.[h.key] === true));
    handWerte = null;
    fuelleRezeptAuswahl(a?.rezeptId || "");
    const ek = a ? einkauf[a.id] : null;
    fuelleLieferantAuswahl(ek?.lieferantId || "");
    f("a-einkaufspreis").value = toInput(ek?.preis);
    setzeHerkunft(a?.eingekauft ? "eingekauft" : "eigen");
    f("edit-extra").style.display = a && !kopie ? "flex" : "none";
    if (a && !kopie) f("edit-toggle").textContent = a.active === false ? "Wieder aktivieren" : "Deaktivieren";
    closeModal("detail-modal");
    openModal("edit-modal");
    if (!a) setTimeout(() => f("a-kategorie").focus(), 50);
    if (kopie) setTimeout(() => { f("a-name").focus(); f("a-name").select(); }, 50);
  }

  f("artikel-neu").addEventListener("click", () => {
    if (!kategorien.some((k) => k.active !== false)) { toast("Bitte zuerst unter «Kategorien» eine Kategorie anlegen"); return; }
    oeffneFormular(null);
  });
  f("detail-edit").addEventListener("click", () => oeffneFormular(offen));
  f("edit-cancel").addEventListener("click", () => closeModal("edit-modal"));
  // Duplizieren: gleicher Artikel als Vorlage, neuer Name und nächste freie Art.-Nr.
  f("edit-duplizieren").addEventListener("click", () => {
    if (!bearbeite) return;
    const vorlage = bearbeite;
    closeModal("edit-modal");
    oeffneFormular(vorlage, true);
  });

  f("edit-save").addEventListener("click", async () => {
    const err = f("edit-error");
    err.textContent = "";
    const name = f("a-name").value.trim();
    const kategorieId = f("a-kategorie").value;
    if (!name) { err.textContent = "Bitte einen Namen eingeben."; return; }
    if (!kategorieId) { err.textContent = "Bitte eine Kategorie wählen."; return; }
    const unterkategorieId = unterVon(kategorieVon(kategorieId)).length ? f("a-unterkategorie").value : "";
    if (unterVon(kategorieVon(kategorieId)).length && !unterkategorieId) { err.textContent = "Bitte eine Unterkategorie wählen."; return; }
    const artikelnummer = f("a-nummer").value.trim();
    if (artikelnummer) {
      const doppelt = artikel.find((a) => (a.artikelnummer || "").toLowerCase() === artikelnummer.toLowerCase() && a.id !== bearbeite?.id);
      if (doppelt) { err.textContent = `Die Art.-Nr. ${artikelnummer} hat bereits «${doppelt.name}».`; return; }
      const b = aktuellerBereich();
      const n = Number(artikelnummer);
      if (b && !(Number.isInteger(n) && n >= b.nrVon && n <= b.nrBis) &&
          !confirm(`Die Art.-Nr. ${artikelnummer} liegt nicht im Bereich von «${b.name}» (${b.nrVon}–${b.nrBis}). Trotzdem speichern?`)) return;
    }
    const lagerung = f("a-lagerung").value === "__eigen" ? f("a-lagerung-eigen").value.trim() : f("a-lagerung").value;
    const preisLaden = parseChf(f("a-preis-laden").value);
    const preisTearoom = parseChf(f("a-preis-tearoom").value);
    if (Number.isNaN(preisLaden)) { err.textContent = "«Preis Laden» ist keine gültige Zahl."; return; }
    if (Number.isNaN(preisTearoom)) { err.textContent = "«Preis Tea Room» ist keine gültige Zahl."; return; }

    const mengeTxt = f("a-menge").value.trim().replace(",", ".");
    const menge = mengeTxt === "" ? null : Number(mengeTxt);
    if (menge !== null && !(menge > 0)) { err.textContent = "«Menge» muss eine Zahl grösser als 0 sein."; return; }
    // Form (freiwillig): aus der Liste oder eigener Text
    const form = f("a-form").value === "__eigen" ? f("a-form-eigen").value.trim() : f("a-form").value;
    // Gleicher Name ist erlaubt, wenn sich Menge oder Form unterscheiden (z.B. Milch 200 ml / 300 ml, Ruchbrot lang / Model)
    const einheitNeu = menge !== null ? f("a-einheit").value : null;
    const gleich = artikel.find((a) => a.id !== bearbeite?.id &&
      a.name.toLowerCase() === name.toLowerCase() &&
      (a.form || "").toLowerCase() === form.toLowerCase() &&
      (a.menge ?? null) === menge && (a.menge == null || (a.einheit || null) === einheitNeu));
    if (gleich) {
      const was = [form, menge !== null ? `${String(menge).replace(".", ",")} ${einheitNeu}` : ""].filter(Boolean).join(", ");
      err.textContent = was
        ? `Es gibt bereits «${name}» (${was}).`
        : "Es gibt bereits einen Artikel mit diesem Namen. Bitte Menge oder Form angeben, um sie zu unterscheiden.";
      return;
    }
    const haltTxt = f("a-haltbarkeit").value.trim();
    const haltbarkeitTage = haltTxt === "" ? null : Number(haltTxt);
    if (haltbarkeitTage !== null && !(Number.isInteger(haltbarkeitTage) && haltbarkeitTage >= 0)) {
      err.textContent = "«Haltbarkeit» bitte als ganze Anzahl Tage eingeben."; return;
    }

    const eingekauft = herkunft === "eingekauft";
    const rezeptId = gewaehltesRezept();
    const einkaufspreis = eingekauft ? parseChf(f("a-einkaufspreis").value) : null;
    if (Number.isNaN(einkaufspreis)) { err.textContent = "«Einkaufspreis» ist keine gültige Zahl."; return; }
    const lieferantId = eingekauft ? f("a-lieferant").value : "";

    let zutatenText = f("a-zutaten").value.trim();
    let allergene = leseAllergene();
    let hinweise = leseHinweise();
    if (rezeptId) {
      const d = deklaration(rezeptId, rezepte, zutaten);
      if (d.fehler) { err.textContent = `Rezept: ${d.fehler}`; return; }
      zutatenText = d.zutaten; allergene = d.allergene; hinweise = d.hinweise;
    }

    const daten = {
      artikelnummer,
      name,
      kategorieId,
      unterkategorieId,
      kategorieName: kategorien.find((k) => k.id === kategorieId)?.name || "",
      abteilungen: [...f("a-abteilungen").querySelectorAll("input:checked")].map((i) => i.value),
      preisLaden,
      preisTearoom,
      menge,
      einheit: menge !== null ? f("a-einheit").value : null,
      form,
      haltbarkeitTage,
      saison: f("a-saison").checked,
      lagerung,
      zutaten: zutatenText,
      eingekauft,
      rezeptId,
      allergene,
      hinweise,
      updatedAt: serverTimestamp(),
      updatedBy: session.profile.name || "",
    };

    const btn = f("edit-save");
    btn.disabled = true;
    try {
      let id = bearbeite?.id;
      if (bearbeite) await updateDoc(doc(db, "artikel", id), daten);
      else id = (await addDoc(collection(db, "artikel"), { ...daten, active: true, createdAt: serverTimestamp() })).id;
      // Einkaufspreis und Lieferant getrennt speichern (nur für den Admin lesbar)
      const alt = einkauf[id];
      if (!eingekauft || (einkaufspreis === null && !lieferantId)) {
        if (alt) await deleteDoc(doc(db, "artikelEinkauf", id));
      } else if (!alt || alt.preis !== einkaufspreis || (alt.lieferantId || "") !== lieferantId) {
        await setDoc(doc(db, "artikelEinkauf", id), { preis: einkaufspreis, lieferantId, updatedAt: serverTimestamp(), updatedBy: session.profile.name || "" });
      }
      toast(bearbeite ? `«${name}» gespeichert` : `«${name}» angelegt`);
      closeModal("edit-modal");
    } catch (e) {
      console.error(e);
      err.textContent = "Speichern fehlgeschlagen. Bitte Verbindung prüfen und erneut versuchen.";
    } finally {
      btn.disabled = false;
    }
  });

  f("edit-toggle").addEventListener("click", async () => {
    if (!bearbeite) return;
    const neu = bearbeite.active === false;
    if (!neu && !confirm(`«${bearbeite.name}» deaktivieren? Die Abteilungen sehen ihn dann grau als «nicht im Verkauf». Er bleibt gespeichert.`)) return;
    try {
      await updateDoc(doc(db, "artikel", bearbeite.id), { active: neu, updatedAt: serverTimestamp(), updatedBy: session.profile.name || "" });
      toast(neu ? "Artikel aktiviert" : "Artikel deaktiviert");
      closeModal("edit-modal");
    } catch (e) { console.error(e); toast("Ändern fehlgeschlagen"); }
  });

  f("edit-delete").addEventListener("click", async () => {
    if (!bearbeite) return;
    if (!confirm(`«${bearbeite.name}» endgültig löschen? Das kann nicht rückgängig gemacht werden.\n\nTipp: «Deaktivieren» blendet den Artikel nur aus.`)) return;
    try {
      await deleteDoc(doc(db, "artikel", bearbeite.id));
      if (einkauf[bearbeite.id]) await deleteDoc(doc(db, "artikelEinkauf", bearbeite.id));
      toast("Artikel gelöscht");
      closeModal("edit-modal");
    } catch (e) { console.error(e); toast("Löschen fehlgeschlagen"); }
  });

  function fuelleKategorieAuswahl(aktuell) {
    const wahl = kategorien.filter((k) => k.active !== false || k.id === aktuell);
    f("a-kategorie").innerHTML = '<option value="">Bitte wählen</option>' +
      wahl.map((k) => `<option value="${k.id}">${esc(k.name)}${k.active === false ? " (inaktiv)" : ""}</option>`).join("");
    f("a-kategorie").value = aktuell || "";
  }

  return {
    setArtikel(list) {
      artikel = list;
      render();
      if (offen && document.getElementById("detail-modal").classList.contains("active")) {
        const neu = list.find((a) => a.id === offen.id);
        if (neu) zeigeDetail(neu); else closeModal("detail-modal");
      }
    },
    setKategorien(list) { kategorien = list; fuelleKategorieFilter(); render(); },
    setRezepte(list) { rezepte = list; nachStammdaten(); },
    setZutaten(list) { zutaten = list; nachStammdaten(); },
    setLieferanten(list) { lieferanten = list; nachStammdaten(); },
    setEinkauf(map) { einkauf = map; nachStammdaten(); },
  };

  // Offene Ansichten nachführen, wenn Rezepte, Zutaten usw. nachgeladen werden
  function nachStammdaten() {
    if (offen && document.getElementById("detail-modal").classList.contains("active")) zeigeDetail(artikel.find((a) => a.id === offen.id) || offen);
    if (f("edit-modal").classList.contains("active")) {
      const r = f("a-rezept").value, l = f("a-lieferant").value;
      fuelleRezeptAuswahl(r);
      fuelleLieferantAuswahl(l);
      if (gewaehltesRezept()) rezeptAnwenden();
    }
  }
}
