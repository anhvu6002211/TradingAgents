// Imported before the live entrypoint so even transitive imports see the same pair.
import {loadBundle, releaseStore} from './desk-release.mjs';
const nonce=process.env.DESK_LAUNCH_ID;
const previous=process.env.DESK_RESTART_FROM;
delete process.env.DESK_LAUNCH_ID;
delete process.env.DESK_RESTART_FROM;
if(!/^[a-f0-9]{32}$/.test(nonce??'') || process.argv.slice(2).join(' ')!=='--live') throw Error('Use the Desk launcher');
const store=releaseStore();
const startup=store.open(previous,Date.now(),true);
loadBundle(startup.bundle);
export const boot={store,current:startup.bundle.id,commit:startup.commit,restarted:!!previous || startup.changing,
  preserved:startup.preserved,
  handoff:({kind,id,preserved})=>store.handoff(nonce,startup.bundle.id,kind,id,Date.now(),preserved)};
// Preloaded by Node --import before linking the application graph.
