import { createClient } from './client.mjs';
import { mountTeamView } from './team-view.mjs';

export function readSelection(url) {
  const params = new URL(url).searchParams, selection = { live: params.get('live') !== '0' };
  for (const key of ['team', 'session', 'role']) { const value = params.get(key); if (value && /^[\w.:-]{1,100}$/u.test(value)) selection[key] = value; }
  for (const key of ['from', 'to']) { const value = params.get(key); if (value && /^\d{1,15}$/u.test(value)) selection[key] = Number(value); }
  return selection;
}
export function selectionURL(url, selection) {
  const next = new URL(url); next.search = '';
  for (const key of ['team', 'session', 'role', 'from', 'to']) if (selection[key]) next.searchParams.set(key, selection[key]);
  if (selection.live === false) next.searchParams.set('live', '0');
  return next;
}
export function mountShell(root, browser = window) {
  const client = createClient(new URL('/', browser.location.href));
  const view = mountTeamView(root, {
    client, selection: readSelection(browser.location.href),
    onSelectionChange: selection => browser.history.pushState(null, '', selectionURL(browser.location.href, selection)),
  });
  const pop = () => view.updateSelection(readSelection(browser.location.href));
  browser.addEventListener('popstate', pop);
  return () => { browser.removeEventListener('popstate', pop); view.unmount(); };
}
if (typeof document !== 'undefined') {
  const root = document.querySelector('#observatory');
  if (root) {
    let unmount = mountShell(root);
    window.addEventListener('pagehide', () => { unmount?.(); unmount = null; });
    window.addEventListener('pageshow', event => { if (event.persisted && !unmount) unmount = mountShell(root); });
  }
}
