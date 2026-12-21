#pragma once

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
