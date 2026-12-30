-- One more desktop, with the button of Mission Control.
tell application "Mission Control" to launch
delay 1.5
tell application "System Events"
	try
		repeat 20 times
			if exists group "Spaces Bar" of group 1 of group "Mission Control" of process "Dock" then exit repeat
			delay 0.3
		end repeat
		click button 1 of group "Spaces Bar" of group 1 of group "Mission Control" of process "Dock"
		set done to "added"
	on error e
		set done to "error " & e
	end try
	delay 1
	key code 53
	delay 1
end tell
return done
