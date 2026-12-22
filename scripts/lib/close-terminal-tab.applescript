on run argv
  if (count of argv) < 1 then return "missing"
  set targetTTY to item 1 of argv
  if targetTTY is "" then return "missing"
  tell application "Terminal"
    repeat with i from 1 to count of windows
      try
        set wId to id of window i
        set tabCount to count of tabs of window id wId
        repeat with j from 1 to tabCount
          try
            set tabTTY to (tty of tab j of window id wId) as text
            if tabTTY is targetTTY then
              if tabCount is 1 then
                close (window id wId) saving no
              else
                close (tab j of window id wId) saving no
              end if
              return "closed"
            end if
          on error
            -- Skip transient or closing tabs.
          end try
        end repeat
      on error
        -- Skip transient or closing windows.
      end try
    end repeat
  end tell
  return "notfound"
end run
