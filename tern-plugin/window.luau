-- tadb Tern Window Plugin
-- Displays online ADB device count + active device name in Tern's status bar
-- and binds Ctrl+Alt+A (and command palette entry) to launch `tadb` in a split pane.

local POLL_INTERVAL_MS = 4000
local CMD_TIMEOUT_MS = 2000

local state = {
	online_count = 0,
	total_count = 0,
	primary_name = nil :: string?,
	adb_missing = false,
	in_flight = false,
}

local function is_windows(): boolean
	return os.getenv("OS") == "Windows_NT" or (os.getenv("LOCALAPPDATA") ~= nil and os.getenv("HOME") == nil)
end

local function build_env(): { [string]: string }
	if is_windows() then
		local base_path = os.getenv("PATH") or os.getenv("Path") or ""
		local local_app = os.getenv("LOCALAPPDATA") or ""
		local user_profile = os.getenv("USERPROFILE") or ""
		local extra = {}
		if local_app ~= "" then
			table.insert(extra, local_app .. "\\tadb\\bin")
			table.insert(extra, local_app .. "\\Android\\Sdk\\platform-tools")
		end
		if user_profile ~= "" then
			table.insert(extra, user_profile .. "\\.bun\\bin")
			table.insert(extra, user_profile .. "\\.local\\bin")
		end
		if base_path ~= "" then
			table.insert(extra, base_path)
		end
		return {
			PATH = table.concat(extra, ";"),
		}
	end

	local home = os.getenv("HOME") or ""
	local base_path = os.getenv("PATH") or "/usr/bin:/bin:/usr/sbin:/sbin"
	local extra = {
		"/opt/homebrew/bin",
		"/usr/local/bin",
	}
	if home ~= "" then
		table.insert(extra, home .. "/.bun/bin")
		table.insert(extra, home .. "/.local/bin")
		table.insert(extra, home .. "/Library/Android/sdk/platform-tools")
	end
	table.insert(extra, base_path)
	return {
		PATH = table.concat(extra, ":"),
	}
end

local function parse_devices_long(stdout: string): (number, number, string?)
	local online = 0
	local total = 0
	local primary_name: string? = nil

	for raw_line in string.gmatch(stdout, "[^\r\n]+") do
		local line = string.match(raw_line, "^%s*(.-)%s*$")
		if line ~= nil and line ~= "" and string.sub(line, 1, 24) ~= "List of devices attached" and string.sub(line, 1, 2) ~= "* " then
			local serial, dev_state = string.match(line, "^(%S+)%s+(%S+)")
			if serial ~= nil and dev_state ~= nil then
				total += 1
				if dev_state == "device" then
					online += 1
					if primary_name == nil then
						local model = string.match(line, "model:(%S+)")
						if model ~= nil and model ~= "" then
							primary_name = string.gsub(model, "_", " ")
						else
							primary_name = serial
						end
					end
				end
			end
		end
	end

	return online, total, primary_name
end

local function refresh_devices()
	if state.in_flight then
		return
	end
	if tern == nil or tern.process == nil or tern.process.run == nil then
		return
	end

	state.in_flight = true
	local adb_bin = os.getenv("TADB_ADB_PATH") or "adb"

	local ok = pcall(function()
		tern.process.run(
			{ adb_bin, "devices", "-l" },
			{ env = build_env(), timeout_ms = CMD_TIMEOUT_MS },
			function(res)
				state.in_flight = false
				if res == nil then
					return
				end
				if res.exit_code == 0 or res.code == 0 then
					state.adb_missing = false
					local stdout = res.stdout or ""
					local online, total, primary = parse_devices_long(stdout)
					state.online_count = online
					state.total_count = total
					state.primary_name = primary
				else
					local stderr = res.stderr or ""
					if string.find(stderr, "No such file", 1, true) ~= nil or string.find(stderr, "not found", 1, true) ~= nil then
						state.adb_missing = true
					end
				end
			end
		)
	end)

	if not ok then
		state.in_flight = false
	end
end

local function resolve_focused_pane(cx: any): string?
	if cx == nil or cx.session == nil then
		return nil
	end
	local ok, pane = pcall(function()
		if cx.session.focused_pane ~= nil then
			return cx.session:focused_pane()
		end
		if cx.session.active_pane ~= nil then
			return cx.session:active_pane()
		end
		return nil
	end)
	if ok and type(pane) == "string" and pane ~= "" then
		return pane
	end
	if ok and type(pane) == "table" and type(pane.id) == "string" and pane.id ~= "" then
		return pane.id
	end
	return nil
end

local function launch_tadb(cx: any)
	if tern == nil or tern.process == nil or tern.process.run == nil then
		return
	end

	local tern_bin = os.getenv("TADB_TERN_PATH") or "tern"
	local tadb_bin = os.getenv("TADB_BIN") or "tadb"
	local pane_id = resolve_focused_pane(cx)

	local argv: { string }
	if pane_id ~= nil then
		argv = { tern_bin, "split", pane_id, "right", "--", tadb_bin }
	else
		argv = { tern_bin, "new", "tab", "--", tadb_bin }
	end

	pcall(function()
		tern.process.run(argv, { env = build_env(), timeout_ms = 5000 }, function(_res)
			-- Fire-and-forget split pane launch
		end)
	end)
end

-- Register palette command and global shortcut (Ctrl+Alt+A)
if tern ~= nil and tern.command ~= nil then
	tern.command({
		id = "open",
		title = "Open tadb (ADB Console)",
		group = "ADB",
		icon = "plug",
		keys = { "ctrl+alt+a" },
		run = launch_tadb,
	})

	tern.command({
		id = "refresh",
		title = "Refresh ADB Devices",
		group = "ADB",
		icon = "restart",
		run = function(_cx)
			refresh_devices()
		end,
	})
end

-- Register status bar segment showing online ADB device count & primary device
if tern ~= nil and tern.chrome ~= nil and tern.chrome.status ~= nil then
	tern.chrome.status(function()
		if state.adb_missing then
			return {
				{
					text = "ADB missing",
					tone = "error",
					icon = "warn",
				},
			}
		end

		if state.online_count > 0 then
			local label = "ADB " .. tostring(state.online_count)
			if state.primary_name ~= nil then
				label = label .. " · " .. state.primary_name
			end
			return {
				{
					text = label,
					tone = "success",
					icon = "plug",
					command = "plugin.tadb.open",
				},
			}
		end

		if state.total_count > 0 then
			return {
				{
					text = "ADB " .. tostring(state.total_count) .. " (unready)",
					tone = "warning",
					icon = "plug",
					command = "plugin.tadb.open",
				},
			}
		end

		return {
			{
				text = "ADB 0",
				tone = "muted",
				icon = "plug",
				command = "plugin.tadb.open",
			},
		}
	end)
end

-- Kick off initial non-blocking device probe and periodic refresh timer
refresh_devices()
if tern ~= nil and tern.timer ~= nil then
	pcall(function()
		if type(tern.timer) == "function" then
			tern.timer(POLL_INTERVAL_MS, refresh_devices)
		elseif type(tern.timer) == "table" and tern.timer.every ~= nil then
			tern.timer.every(POLL_INTERVAL_MS, refresh_devices)
		end
	end)
end
