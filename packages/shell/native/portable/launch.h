#pragma once

/// In each bridge script, `send` being its message sender. What a page says of the links it was given
/// (`__shell.heard`, `__shell.expect`), and that it's there: loaded, or shown again as it was kept.
#define SD_BRIDGE_LINKS(send) "heard:(seq)=>" send "({t:'heard',seq}),expect:(state,redirect)=>" send "({t:'expect',state,redirect})"
#define SD_BRIDGE_READY(send)                                              \
  "document.addEventListener('DOMContentLoaded',()=>" send "({t:'ready'}));" \
  "addEventListener('pageshow',(e)=>{if(e.persisted)" send "({t:'ready'});});" \
  "addEventListener('pagehide',()=>{for(let i=q.length;i--;)if(q[i][0]==='openUrls')q.splice(i,1);});" /* another page gets them */

// Only a window with a launch layer asks for a frame. Keep DOMContentLoaded / ready
// independent: the bridge must already work while the app restores its first pane.
// Hidden views may suspend animation frames, so a fast page that arrives during
// the delay can reveal immediately. readyTimeoutMs also works without any script.
#define SD_REQUEST_FRAME "window.dispatchEvent(new Event('desktop:request-frame'))"
#define SD_WATCH_FRAME(send) \
  "addEventListener('desktop:request-frame',()=>{" \
    "const done=()=>" send "({t:'painted'});" \
    "const drawn=()=>document.hidden?done():requestAnimationFrame(()=>requestAnimationFrame(done));" \
    "if(document.querySelector('meta[name=desktop-panes][content=pending]'))" \
      "addEventListener('desktop:pane-shown',drawn,{once:true});" \
    "else drawn();" \
  "},{once:true});"
