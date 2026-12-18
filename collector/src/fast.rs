//! Data that changes all the time: Herdr, peripherals, this PC, the server.
use crate::{Res, read_json, run, section, write_atomic};
use chrono::Local;
use serde_json::{Value, json};
use std::{fs, path::Path, process::Command};

/// Longest gap between two runs that still counts as work. The timer runs every 2 minutes.
const MAX_GAP: i64 = 300;

/// Herdr does not log working time, so it is sampled: the time since the last run counts if an agent works now.
fn add_working(old: &Value, day: &str, now: i64, working: bool) -> Value {
    let same_day = old["day"] == day;
    let gap = now - old["at"].as_i64().unwrap_or(now);
    let before = if same_day {
        old["secs"].as_i64().unwrap_or(0)
    } else {
        0
    };
    let add = if same_day && working && (0..=MAX_GAP).contains(&gap) {
        gap
    } else {
        0
    };
    json!({ "day": day, "at": now, "secs": before + add })
}

/// Herdr logs no token count. Terminal titles are left out on purpose: they can hold private text.
fn herdr(home: &Path, state: &Path) -> Res<Value> {
    let today = read_json(&home.join(".config/herdr-app/telemetry/today.json"))?;
    let terms = read_json(&home.join(".local/state/herdr-core/default/terminals.json"))?;
    let live: Vec<&Value> = terms["terminals"]
        .as_object()
        .into_iter()
        .flat_map(|o| o.values())
        .filter(|t| t["state"] == "live")
        .collect();
    let agents: Vec<Value> = live
        .iter()
        .filter(|t| t["status"]["app"].is_string())
        .map(|t| json!({ "app": t["status"]["app"], "state": t["status"]["state"] }))
        .collect();
    let now = Local::now();
    let working = agents.iter().any(|a| a["state"] == "working");
    let path = state.join("herdr-working.json");
    let sample = add_working(
        &read_json(&path).unwrap_or_default(),
        &now.format("%Y-%m-%d").to_string(),
        now.timestamp(),
        working,
    );
    write_atomic(&path, state, &sample)?;
    Ok(
        json!({ "working_secs": sample["secs"], "agents_open": today["agents_open"],
               "agents_working": today["agents_working"], "tokens": null, "day": today["day"], "open_secs": today["open_secs"],
               "foreground_secs": today["foreground_secs"], "terminals_live": live.len(), "agents": agents }),
    )
}

fn monitors() -> Res<Value> {
    parse_monitors(&run(Command::new("hyprctl").args(["monitors", "-j"]))?)
}

fn parse_monitors(text: &str) -> Res<Value> {
    let v: Value = serde_json::from_str(text)?;
    Ok(v.as_array()
        .ok_or("hyprctl : réponse inattendue")?
        .iter()
        .map(|m| {
            // make + model: the full description also holds the serial number.
            json!({ "name": m["name"], "make": m["make"], "model": m["model"], "width": m["width"], "height": m["height"],
                    "refresh": m["refreshRate"], "scale": m["scale"], "x": m["x"], "y": m["y"],
                    "transform": m["transform"], "focused": m["focused"] })
        })
        .collect())
}

/// Reads the sinks and sources of the Audio part of `wpctl status`.
fn parse_wpctl(text: &str) -> Value {
    let (mut audio, mut kind, mut out) = (false, "", vec![]);
    for line in text.lines() {
        if !line.starts_with([' ', '\t']) && !line.is_empty() {
            audio = line.trim() == "Audio";
        }
        let body = line.trim_start_matches([' ', '│', '├', '└', '─']);
        if body.ends_with(':') {
            kind = match body {
                "Sinks:" => "sortie",
                "Sources:" => "entrée",
                _ => "",
            };
            continue;
        }
        if !audio || kind.is_empty() {
            continue;
        }
        let default = body.starts_with('*');
        let Some((id, rest)) = body.trim_start_matches(['*', ' ']).split_once(". ") else {
            continue;
        };
        let Ok(id) = id.parse::<u32>() else {
            continue;
        };
        let (name, vol) = rest.split_once("[vol:").unwrap_or((rest, ""));
        let volume = vol.split([' ', ']']).find_map(|s| s.parse::<f64>().ok());
        out.push(
            json!({ "id": id, "kind": kind, "name": name.trim(), "default": default,
                         "volume": volume, "muted": vol.contains("MUTED") }),
        );
    }
    json!(out)
}

pub fn audio() -> Res<Value> {
    Ok(parse_wpctl(&run(Command::new("wpctl").arg("status"))?))
}

fn parse_lsusb(text: &str) -> Value {
    text.lines()
        .filter_map(|l| l.split_once(": ID ")?.1.split_once(' '))
        .filter(|(_, name)| !name.contains("root hub"))
        .map(|(id, name)| json!({ "id": id, "name": name.trim() }))
        .collect()
}

/// Real keyboards have LEDs and sysrq; buttons, lid switch and audio jacks do not.
fn parse_inputs(text: &str) -> Value {
    let mut out: Vec<Value> = vec![];
    for block in text.split("\n\n") {
        let get = |p: &str| block.lines().find_map(|l| l.strip_prefix(p)).unwrap_or("");
        let (name, handlers) = (get("N: Name=").trim_matches('"'), get("H: Handlers="));
        let keyboard = handlers.contains("sysrq") && handlers.contains("leds");
        let kind = match (keyboard, handlers.contains("mouse")) {
            (true, true) => "clavier + pointeur",
            (true, false) => "clavier",
            (false, true) => "pointeur",
            _ => continue,
        };
        let item = json!({ "name": name, "kind": kind });
        if !out.contains(&item) {
            out.push(item);
        }
    }
    json!(out)
}

fn batteries() -> Value {
    let mut out = vec![];
    for e in fs::read_dir("/sys/class/power_supply")
        .into_iter()
        .flatten()
        .flatten()
    {
        let get = |f: &str| {
            fs::read_to_string(e.path().join(f))
                .map(|s| s.trim().to_string())
                .ok()
        };
        if get("type").as_deref() != Some("Battery") {
            continue;
        }
        let Some(level) = get("capacity").and_then(|c| c.parse::<u64>().ok()) else {
            continue;
        };
        let device = get("scope").as_deref() == Some("Device");
        let name = if device {
            get("model_name")
        } else {
            Some("Batterie du PC".into())
        };
        out.push(json!({ "name": name, "percent": level, "status": get("status") }));
    }
    out.sort_by_key(|b| b["name"].to_string());
    json!(out)
}

/// CPU sensor first; otherwise the first zone that gives a value. Input: (type, millidegrees).
fn pick_temp(zones: &[(String, String)]) -> Option<f64> {
    let read = |t: &str| t.parse::<f64>().ok().map(|m| (m / 100.0).round() / 10.0);
    ["x86_pkg_temp", "TCPU", "cpu"]
        .iter()
        .find_map(|want| {
            zones
                .iter()
                .find(|(kind, _)| kind.starts_with(want))
                .and_then(|(_, t)| read(t))
        })
        .or_else(|| zones.iter().find_map(|(_, t)| read(t)))
}

fn cpu_temp() -> Option<f64> {
    let mut zones = vec![];
    for e in fs::read_dir("/sys/class/thermal").ok()?.flatten() {
        let get = |f: &str| fs::read_to_string(e.path().join(f)).map(|s| s.trim().to_string());
        if let (Ok(kind), Ok(temp)) = (get("type"), get("temp")) {
            zones.push((kind, temp));
        }
    }
    zones.sort();
    pick_temp(&zones)
}

/// First GPU of the CSV output, or null. Unknown values ("[N/A]") become null.
fn parse_gpu(csv: &str) -> Value {
    let cols: Vec<&str> = csv
        .lines()
        .next()
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .collect();
    let [name, temp, util, used, total] = cols[..] else {
        return Value::Null;
    };
    let n = |s: &str| s.parse::<f64>().ok();
    json!({ "name": name, "temp_c": n(temp), "util_pct": n(util), "vram_used_mb": n(used), "vram_total_mb": n(total) })
}

/// Null without an NVIDIA card, and while the card sleeps: nvidia-smi would wake it and drain a laptop battery.
fn gpu() -> Value {
    let asleep = fs::read_dir("/sys/bus/pci/drivers/nvidia")
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| {
            fs::read_to_string(e.path().join("power/runtime_status"))
                .is_ok_and(|s| s.trim() == "suspended")
        });
    if asleep {
        return Value::Null;
    }
    run(Command::new("nvidia-smi").args([
        "--query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total",
        "--format=csv,noheader,nounits",
    ]))
    .map_or(Value::Null, |t| parse_gpu(&t))
}

/// `arp_type` is the kernel interface type: 1 is Ethernet (also used by Wi-Fi and virtual links), 772 is loopback.
fn net_kind(arp_type: &str, wireless: bool, hardware: bool) -> Option<&'static str> {
    match arp_type {
        "772" => None,
        _ if wireless => Some("wifi"),
        "1" if hardware => Some("ethernet"),
        "1" => Some("virtual"),
        _ => Some("tunnel"),
    }
}

/// The kernel gives -1, or an error, when the speed is unknown.
fn parse_speed(text: &str) -> Option<u64> {
    text.trim().parse().ok().filter(|s| *s > 0)
}

/// No address is read: only names and states.
fn network() -> Res<Value> {
    let mut out = vec![];
    for e in fs::read_dir("/sys/class/net")?.flatten() {
        let dir = e.path();
        let get = |f: &str| {
            fs::read_to_string(dir.join(f))
                .unwrap_or_default()
                .trim()
                .to_string()
        };
        let Some(kind) = net_kind(
            &get("type"),
            dir.join("wireless").exists(),
            dir.join("device").exists(),
        ) else {
            continue;
        };
        out.push(json!({ "name": e.file_name().to_string_lossy(), "kind": kind, "state": get("operstate"),
                         "speed_mbps": parse_speed(&get("speed")) }));
    }
    out.sort_by_key(|i| i["name"].to_string());
    Ok(json!(out))
}

fn meminfo(text: &str, key: &str) -> Option<u64> {
    let line = text
        .lines()
        .find_map(|l| l.strip_prefix(key)?.strip_prefix(':'))?;
    Some(line.split_whitespace().next()?.parse::<u64>().ok()? * 1024)
}

fn host(home: &Path) -> Res<Value> {
    let read = |p: &str| fs::read_to_string(p).map(|s| s.trim().to_string());
    let mem = read("/proc/meminfo")?;
    let total = meminfo(&mem, "MemTotal").ok_or("MemTotal absent")?;
    let free = meminfo(&mem, "MemAvailable").ok_or("MemAvailable absent")?;
    let cpuinfo = read("/proc/cpuinfo")?;
    let cpu = cpuinfo
        .lines()
        .find(|l| l.starts_with("model name"))
        .and_then(|l| l.split_once(": "))
        .map(|x| x.1);
    let df = run(Command::new("df")
        .args(["-B1", "--output=size,avail"])
        .arg(home))?;
    let disk: Vec<u64> = df
        .lines()
        .nth(1)
        .unwrap_or("")
        .split_whitespace()
        .filter_map(|x| x.parse().ok())
        .collect();
    let [size, avail] = disk[..] else {
        return Err("df : réponse inattendue".into());
    };
    let uptime = read("/proc/uptime")?
        .split('.')
        .next()
        .and_then(|s| s.parse::<u64>().ok());
    let loadavg = read("/proc/loadavg")?;
    let load = |i| {
        loadavg
            .split(' ')
            .nth(i)
            .and_then(|s| s.parse::<f64>().ok())
    };
    let swap_total = meminfo(&mem, "SwapTotal").unwrap_or(0);
    let swap_used = swap_total.saturating_sub(meminfo(&mem, "SwapFree").unwrap_or(0));
    Ok(
        json!({ "hostname": read("/proc/sys/kernel/hostname")?, "kernel": read("/proc/sys/kernel/osrelease")?,
               "cpu": cpu, "threads": cpuinfo.matches("processor\t").count(), "load1": load(0), "load5": load(1),
               "uptime": uptime, "temp_c": cpu_temp(), "swap_used": swap_used, "swap_total": swap_total,
               "mem_used": total.saturating_sub(free), "mem_total": total,
               "disk_used": size.saturating_sub(avail), "disk_total": size }),
    )
}

fn proxmox(host: &str) -> Res<Value> {
    if host.is_empty() {
        return Ok(json!({ "disabled": true, "nodes": [], "guests": [], "storage": [] }));
    }
    let out = run(Command::new("ssh").args([
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "--",
        host,
        "pvesh get /cluster/resources --output-format json",
    ]))?;
    Ok(pick_resources(&serde_json::from_str(&out)?))
}

fn pick_resources(v: &Value) -> Value {
    let pick = |types: &[&str]| -> Vec<Value> {
        let mut rows: Vec<Value> = v
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| r["type"].as_str().is_some_and(|t| types.contains(&t)))
            .map(|r| {
                let name = ["name", "storage", "node"].iter().find_map(|k| r[*k].as_str());
                json!({ "name": name, "type": r["type"], "vmid": r["vmid"], "status": r["status"], "cpu": r["cpu"],
                        "mem": r["mem"], "maxmem": r["maxmem"], "disk": r["disk"], "maxdisk": r["maxdisk"],
                        "uptime": r["uptime"], "netin": r["netin"], "netout": r["netout"],
                        "kind": r["plugintype"].as_str().or(r["type"].as_str()) })
            })
            .collect();
        rows.sort_by_key(|r| (r["vmid"].as_u64(), r["name"].to_string()));
        rows
    };
    json!({ "nodes": pick(&["node"]), "guests": pick(&["lxc", "qemu"]), "storage": pick(&["storage"]) })
}

/// Only names and states are kept: no IP, key or account.
/// exit_node: the device offers to be an exit node. exit_node_active: this PC uses it now.
fn tailscale() -> Res<Value> {
    let v: Value =
        serde_json::from_str(&run(Command::new("tailscale").args(["status", "--json"]))?)?;
    let device = |p: &Value| {
        json!({ "name": p["HostName"], "os": p["OS"], "online": p["Online"],
                                   "exit_node": p["ExitNodeOption"] == true, "exit_node_active": p["ExitNode"] == true })
    };
    let mut devices: Vec<Value> = v["Peer"]
        .as_object()
        .into_iter()
        .flat_map(|o| o.values())
        .map(device)
        .collect();
    devices.push(device(&v["Self"]));
    devices.sort_by_key(|d| d["name"].to_string());
    Ok(json!({ "state": v["BackendState"], "devices": devices }))
}

pub fn collect(home: &Path, state: &Path, pve_host: &str) -> Value {
    let inputs = fs::read_to_string("/proc/bus/input/devices")
        .map(|t| parse_inputs(&t))
        .map_err(Into::into);
    json!({
        "herdr": section("herdr", herdr(home, state)),
        "devices": {
            "host": section("host", self::host(home)),
            "gpu": gpu(),
            "network": section("network", network()),
            "monitors": section("monitors", monitors()),
            "audio": section("audio", audio()),
            "inputs": section("inputs", inputs),
            "batteries": batteries(),
            "usb": section("usb", run(&mut Command::new("lsusb")).map(|t| parse_lsusb(&t))),
        },
        "server": {
            "proxmox": section("proxmox", proxmox(pve_host)),
            "tailscale": section("tailscale", tailscale()),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wpctl_reads_only_audio_sinks_and_sources() {
        let text = "Audio\n ├─ Devices:\n │      48. Card [alsa]\n ├─ Sinks:\n │      34. Built-in [vol: 0.50 MUTED]\n │  *   60. USB Interface (2nd Gen.) Headphones [vol: 1.00]\n ├─ Sources:\n │      61. Mic [vol: 1.00]\n ├─ Filters:\n │      55. x [Audio/Source]\nVideo\n ├─ Sources:\n │  *   86. WebCam\n";
        let v = parse_wpctl(text);
        assert_eq!(v.as_array().unwrap().len(), 3);
        assert_eq!(
            v[0],
            json!({"id":34,"kind":"sortie","name":"Built-in","default":false,"volume":0.5,"muted":true})
        );
        assert_eq!(v[1]["name"], "USB Interface (2nd Gen.) Headphones");
        assert_eq!(v[1]["default"], true);
        assert_eq!((&v[1]["id"], &v[2]["id"]), (&json!(60), &json!(61)));
        assert_eq!(v[2]["kind"], "entrée");
    }

    #[test]
    fn monitors_keep_the_rotation() {
        let v = parse_monitors(
            r#"[{"name":"DP-1","width":1920,"height":1080,"transform":1},{"name":"DP-2","transform":0},{"name":"DP-3"}]"#,
        )
        .unwrap();
        assert_eq!(v[0]["transform"], 1);
        // Width and height stay those of the unrotated mode, as Hyprland gives them.
        assert_eq!(
            (&v[0]["width"], &v[0]["height"]),
            (&json!(1920), &json!(1080))
        );
        assert_eq!(v[1]["transform"], 0);
        assert!(v[2]["transform"].is_null());
    }

    #[test]
    fn lsusb_skips_root_hubs() {
        let v = parse_lsusb(
            "Bus 001 Device 001: ID 1d6b:0002 Linux Foundation 2.0 root hub\nBus 001 Device 004: ID 1234:0001 Example Corp. Dock\n",
        );
        assert_eq!(v, json!([{"id":"1234:0001","name":"Example Corp. Dock"}]));
    }

    #[test]
    fn inputs_keep_keyboards_and_pointers() {
        let t = "N: Name=\"Power Button\"\nH: Handlers=kbd event2 \n\nN: Name=\"Keyboard\"\nH: Handlers=sysrq kbd leds event30 \n\nN: Name=\"Pad\"\nH: Handlers=event6 mouse4 \n";
        assert_eq!(
            parse_inputs(t),
            json!([{"name":"Keyboard","kind":"clavier"},{"name":"Pad","kind":"pointeur"}])
        );
    }

    #[test]
    fn resources_are_split_by_type() {
        let v = pick_resources(
            &json!([{"type":"lxc","name":"b","vmid":102},{"type":"lxc","name":"a","vmid":101,"netin":5,"netout":6},{"type":"node","node":"node1"},{"type":"storage","storage":"local","plugintype":"dir"},{"type":"sdn"}]),
        );
        assert_eq!(v["guests"][0]["name"], "a");
        assert_eq!(
            (&v["guests"][0]["netin"], &v["guests"][0]["netout"]),
            (&json!(5), &json!(6))
        );
        assert_eq!(v["nodes"][0]["name"], "node1");
        assert_eq!(
            (&v["storage"][0]["kind"], &v["guests"][0]["kind"]),
            (&json!("dir"), &json!("lxc"))
        );
    }

    #[test]
    fn proxmox_is_off_without_a_host() {
        assert_eq!(proxmox("").unwrap()["disabled"], true);
    }

    #[test]
    fn gpu_reads_the_first_card() {
        let v = parse_gpu("Example GPU, 64, 35, 1024, 8188\nOther GPU, 1, 1, 1, 1\n");
        assert_eq!(
            v,
            json!({"name":"Example GPU","temp_c":64.0,"util_pct":35.0,"vram_used_mb":1024.0,"vram_total_mb":8188.0})
        );
        assert_eq!(
            parse_gpu("Example GPU, 64, [N/A], 1, 2")["util_pct"],
            Value::Null
        );
        assert_eq!(parse_gpu(""), Value::Null);
    }

    #[test]
    fn temperature_prefers_the_cpu_sensor() {
        let zones = |l: &[(&str, &str)]| {
            l.iter()
                .map(|(a, b)| (a.to_string(), b.to_string()))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            pick_temp(&zones(&[("acpitz", "27800"), ("x86_pkg_temp", "86040")])),
            Some(86.0)
        );
        assert_eq!(pick_temp(&zones(&[("acpitz", "27800")])), Some(27.8));
        assert_eq!(pick_temp(&[]), None);
    }

    #[test]
    fn network_kinds_and_speed() {
        assert_eq!(net_kind("772", false, false), None);
        assert_eq!(net_kind("1", true, true), Some("wifi"));
        assert_eq!(net_kind("1", false, true), Some("ethernet"));
        assert_eq!(net_kind("1", false, false), Some("virtual"));
        assert_eq!(net_kind("65534", false, false), Some("tunnel"));
        assert_eq!(
            (parse_speed("2500\n"), parse_speed("-1"), parse_speed("")),
            (Some(2500), None, None)
        );
    }

    #[test]
    fn working_time_is_sampled_per_day() {
        let old = json!({"day":"2026-01-01","at":1000,"secs":60});
        let secs = |day, now, working| add_working(&old, day, now, working)["secs"].clone();
        assert_eq!(secs("2026-01-01", 1120, true), 180);
        assert_eq!(secs("2026-01-01", 1120, false), 60);
        assert_eq!(secs("2026-01-01", 9000, true), 60);
        assert_eq!(secs("2026-01-02", 1120, true), 0);
        assert_eq!(add_working(&Value::Null, "2026-01-01", 1, true)["secs"], 0);
    }
}
