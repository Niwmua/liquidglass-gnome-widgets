# Changelog

All notable changes to Liquid Glass Widgets for GNOME are documented in this file.

## [0.2.1] - 2026-12-14

### Fixed
- **Screen Time** (`screentime`): match GNOME Shell `TimeLimitsManager`'s `UserState` enum (`1 = ACTIVE`, `0 = INACTIVE`) so recorded activity from `session-active-history.json` is counted accurately.

## [0.2.0] - 2026-12-14

### Added
- **GNOME Shell 51 support** (51.x): migrated shader effects to `Clutter.ShaderEffect` (`vfunc_get_static_snippet` + `set_uniform_float`) while retaining `Shell.GLSLEffect` compatibility for GNOME 48–50.
- **Batteries** (`batteries`): live UPower D-Bus battery rings for laptop and wireless peripherals in Small (2×2) and Wide layouts.
- **Reminders** (`reminders`): interactive desktop checklist synced with Evolution Data Server (`VTODO`) plus built-in local reminders in Small, Wide and Large layouts.
- **Photos** (`photos`): rotating local-folder photo frame with smooth crossfades, shuffle, optional caption and folder picker.
- **Quick Notes** (`notes`): macOS Notes-style golden header card backed by a built-in scratchpad or a live-watched local Markdown/text file.
- **System Monitor** (`sysmon`): `/proc` and `/sys` CPU, RAM, temperature and network rings with sparklines.
- **Quick Controls** (`controls`): Control Center-style toggles for Dark Mode, Focus (Do Not Disturb), Night Light and Keep Awake (`org.gnome.SessionManager` inhibitor).
- **Stocks & Crypto** (`stocks`): no-key live quotes with sparklines and green/red % change badges.
- **Screen Time** (`screentime`): rolling 7-day desktop usage bar chart from GNOME Wellbeing (`session-active-history.json`).
- **System** tab in preferences to organize the new system widgets alongside Clocks, Widgets and Appearance.

## [0.1] - 2026-10-15

### Added
- Initial GNOME Shell port of `liquidglass-kde-widgets`: Analog Clocks I–III, Digital Clock, Glass Text Clock, World Clocks (City I–III, Digital), Calendar (with Evolution Data Server events), Weather (Open-Meteo), Music (MPRIS + LRCLIB lyrics) and Timer (lock-screen persistent).
