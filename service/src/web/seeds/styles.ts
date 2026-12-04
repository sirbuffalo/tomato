// Extends the palette and form controls already used by the account pages.
export const SEED_STYLES = `
.seed-site {
  --content-width: 66rem;
  background: var(--canvas);
  display: flex;
  flex-direction: column;
}
.seed-site .site-width { width: min(100% - 2.5rem, var(--content-width)); margin-inline: auto; }
.seed-site main { flex: 1; padding: clamp(2rem, 6vw, 4.4rem) 0 4rem; background: none; border: 0; border-radius: 0; box-shadow: none; }
.seed-site h1 { font-size: clamp(2.35rem, 5vw, 4rem); margin: 0 0 .65rem; line-height: 1.08; }
.seed-site h2 { font-size: 1.45rem; margin: 0 0 .7rem; padding: 0; border: 0; }
.seed-site h3 { font-size: 1.05rem; margin: 0; }
.seed-site h1, .seed-site h2 { text-wrap: initial; }
.seed-site p { margin: 0 0 1rem; }
.seed-site .lead { color: var(--muted); font-size: clamp(1.05rem, 2.2vw, 1.23rem); max-width: 43rem; }
.seed-site .site-header, .seed-site .site-footer { background: var(--surface); border-block-end: 1px solid var(--line); }
.seed-site .site-header nav, .seed-site .site-footer > div { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .5rem 1.2rem; padding-block: .8rem; }
.seed-site .site-footer { border-block: 1px solid var(--line) 0; color: var(--muted); }
.seed-site .site-footer > div { padding-block: 1.35rem; }
.seed-site .site-footer a { color: var(--muted); font-size: .91rem; }
.seed-site .site-footer > div > div { display: flex; gap: 1rem; }
.seed-site .brand strong { color: var(--accent); }
.seed-site .nav-links { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem 1.2rem; font-size: .91rem; font-weight: 650; }
.seed-site .nav-links > a:not(.button) { color: var(--text); text-decoration: none; min-height: 2.75rem; display: inline-flex; align-items: center; }
.seed-site .nav-links > a:hover { text-decoration: underline; }
.seed-site .button {
  display: inline-flex; align-items: center; justify-content: center; min-height: 2.75rem;
  padding: .55rem .95rem; border: 1px solid transparent; border-radius: var(--radius-control);
  background: var(--accent); color: var(--on-accent); font-weight: 670; text-decoration: none;
}
.seed-site .button:hover { background: var(--accent-hover); }
.seed-site .button.secondary { background: var(--surface); border-color: var(--control); color: var(--text); }
.seed-site .button.secondary:hover { background: var(--wash); }
.seed-site .skip { position: absolute; inset: .5rem auto auto .5rem; padding: .6rem; z-index: 1; background: var(--surface); transform: translateY(-150%); }
.seed-site .skip:focus { transform: none; }
.seed-site .intro { margin-block-end: 2.75rem; }
.seed-site .search { display: flex; flex-wrap: wrap; align-items: end; gap: .55rem; max-width: 37rem; }
.seed-site .search > div { flex: 1 1 12rem; }
.seed-site .search label { margin-top: 0; }
.seed-site .search button { margin: 0; }
.seed-site .section-head { display: flex; align-items: baseline; justify-content: space-between; gap: .5rem 1rem; flex-wrap: wrap; }
.seed-site .seed-list { list-style: none; margin: 0; padding: 0; display: grid; gap: .65rem; }
.seed-site .seed-row { background: var(--surface); border: 1px solid var(--line); border-radius: .8rem; padding: 1rem 1.15rem; }
.seed-site .seed-row h3 a { text-decoration: none; }
.seed-site .seed-row h3 a:hover { text-decoration: underline; }
.seed-site .seed-row p { margin: .35rem 0 0; color: var(--muted); }
.seed-site .seed-row .row-head, .seed-site .inline { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .7rem; }
.seed-site .row-head { justify-content: space-between; }
.seed-site .pill { display: inline-block; background: var(--wash); border: 1px solid var(--line); border-radius: 10rem; padding: .13rem .62rem; color: var(--text); font-size: .82rem; font-weight: 660; }
.seed-site .pill-good { color: var(--focus); }
.seed-site .pill-warn { color: var(--danger); }
.seed-site .pagination { margin-block-start: 1rem; }
.seed-site .panel { background: var(--surface); border: 1px solid var(--line); border-radius: .9rem; padding: clamp(1rem, 3vw, 1.55rem); }
.seed-site .panel > :last-child, .seed-site section > :last-child { margin-bottom: 0; }
.seed-site .empty { color: var(--muted); }
.seed-site .breadcrumbs { margin-bottom: 1rem; font-size: .91rem; }
.seed-site .details-grid, .seed-site .submit-grid { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: 1.25rem; align-items: start; }
.seed-site .stack { display: grid; gap: 1.15rem; min-width: 0; }
.seed-site .narrow { max-width: 46rem; }
.seed-site .detail-heading { margin-bottom: 1.4rem; }
.seed-site .detail-heading h1 { margin-block: .35rem .6rem; }
.seed-site dl { margin: 0; }
.seed-site dl > div + div { border-top: 1px solid var(--line); padding-top: .6rem; margin-top: .6rem; }
.seed-site dt { font-size: .83rem; font-weight: 700; color: var(--muted); }
.seed-site dd { margin: .14rem 0 0; }
.seed-site pre { margin-block: .65rem; }
.seed-site pre code { white-space: pre; }
.seed-site .compact { padding-left: 1.25rem; margin: .45rem 0; }
.seed-site .compact li + li { margin-top: .34rem; }
.seed-site details { margin-block: .85rem; }
.seed-site summary { cursor: pointer; color: var(--text); font-weight: 650; }
.seed-site small { color: var(--muted); }
.seed-site .note { display: block; margin-block: .2rem .5rem; }
.seed-site .field-group { border: 0; margin: 0; padding: 0; }
.seed-site .field-group legend { font-weight: 700; }
.seed-site textarea, .seed-site select { width: 100%; min-height: 2.85rem; padding: .65rem .8rem; border: 1px solid var(--control); border-radius: var(--radius-control); background: var(--surface); color: var(--text); font: inherit; }
.seed-site textarea { resize: vertical; }
.seed-site input[type="checkbox"] { width: auto; min-height: auto; }
.seed-site .field-group:has(.checkbox-list) { margin-block: 1rem .4rem; min-inline-size: 0; }
.seed-site .checkbox-list { display: grid; gap: .5rem; margin-block-start: .5rem; }
.seed-site .checkbox-list label {
  display: flex; align-items: center; gap: .65rem;
  min-height: 2.75rem; margin: 0; padding: .5rem .75rem;
  border: 1px solid var(--line); border-radius: var(--radius-control);
  background: var(--surface); cursor: pointer;
}
.seed-site .checkbox-list label:hover:has(input:enabled) { background: var(--wash); }
.seed-site .checkbox-list label:has(input:checked:enabled) { background: var(--wash); border-color: var(--control); }
.seed-site .checkbox-list label:has(input:disabled) { color: var(--muted); cursor: default; }
.seed-site .checkbox-list input[type="checkbox"] {
  flex: none; width: 1.25rem; height: 1.25rem; margin: 0; padding: 0;
  accent-color: var(--accent); cursor: inherit;
}
@media (min-width: 38rem) {
  .seed-site .checkbox-list { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.seed-site :is(textarea, select, summary):focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
.seed-site .form-error { margin-block: .8rem 0; }
.seed-site .prose > :not(:first-child):is(h2, h3, h4, h5, h6) { margin-top: 1.35rem; }
.seed-site .prose blockquote { margin: .8rem 0; border-inline-start: 3px solid var(--line); padding-inline-start: 1rem; color: var(--muted); }
.seed-site .table-scroll { overflow: auto; max-width: 100%; }
.seed-site table { width: 100%; border-collapse: collapse; text-align: start; }
.seed-site th, .seed-site td { border-bottom: 1px solid var(--line); padding: .5rem; vertical-align: top; text-align: start; }
.seed-site .status-actions { margin-block: .7rem; }
.seed-site .status-actions button { margin: 0; }
@media (max-width: 44rem) {
  .seed-site .details-grid, .seed-site .submit-grid { grid-template-columns: 1fr; }
  .seed-site .site-width { width: min(100% - 1.75rem, var(--content-width)); }
}
@media (max-width: 32rem) {
  .seed-site .nav-links { gap: .3rem .8rem; }
  .seed-site .nav-links > .button { font-size: .84rem; padding-inline: .65rem; }
}
`;
