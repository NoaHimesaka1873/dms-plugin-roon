import QtQuick
import qs.Common
import qs.Modules.Plugins
import qs.DCommon.Widgets
import "./services"
import "./components"

PluginSettings {
    id: root
    pluginId: "roon"

    readonly property var sizeOptions: [
        { label: "Small", value: "0" },
        { label: "Medium", value: "1" },
        { label: "Large", value: "2" },
        { label: "Largest", value: "3" }
    ]

    function sizeLabel(v) {
        const o = sizeOptions.find(x => x.value === String(v));
        return o ? o.label : "Large";
    }

    Component.onCompleted: RoonService.detectRoonApp()

    // ---- Connection --------------------------------------------------------------
    StyledText {
        width: parent.width
        text: "Connection"
        font.pixelSize: Theme.fontSizeLarge
        font.weight: Font.Bold
        color: Theme.surfaceText
    }

    StyledText {
        width: parent.width
        text: {
            const s = RoonService.connectionState;
            if (RoonService.arcMode) {
                if (s === "paired")
                    return "Showing ARC" + (RoonService.coreName ? ", connected to " + RoonService.coreName : "") + (RoonService.statusMessage ? ". " + RoonService.statusMessage : "");
                return "ARC: " + (RoonService.statusMessage || "Disconnected");
            }
            if (s === "paired")
                return "Connected to " + RoonService.coreName + " (" + RoonService.coreHost + ":" + RoonService.coreHttpPort + ")";
            if (s === "unauthorized")
                return "Found " + RoonService.coreName + ". Enable \"" + RoonService.extensionName + "\" in Roon → Settings → Extensions.";
            if (s === "discovering")
                return RoonService.statusMessage || "Looking for Roon Server…";
            if (RoonService.bridgeState === "crashed")
                return "Bridge crashed. Check the shell log.";
            return RoonService.statusMessage || "Disconnected";
        }
        font.pixelSize: Theme.fontSizeSmall
        color: RoonService.connectionState === "paired" ? Theme.primary : Theme.surfaceVariantText
        wrapMode: Text.WordWrap
    }

    Column {
        width: parent.width
        spacing: Theme.spacingXS
        visible: RoonService.bothSources

        SourceToggle {}

        StyledText {
            width: parent.width
            text: "Show Roon's zones, or ARC on this machine through Loom ARC. The same switch is in the popout and the dash tab. With only one of them available, the plugin uses that one."
            font.pixelSize: Theme.fontSizeSmall
            color: Theme.surfaceVariantText
            wrapMode: Text.WordWrap
        }
    }

    Row {
        spacing: Theme.spacingS

        DButton {
            text: "Restart bridge"
            iconName: "restart_alt"
            onClicked: RoonService.restartBridge()
        }

        DButton {
            visible: !RoonService.arcMode
            text: "Re-pair"
            iconName: "link_off"
            onClicked: RoonService.forgetCore()
        }
    }

    SelectionSetting {
        settingKey: "connectionMode"
        label: "Connection mode"
        description: "Auto-discover finds Roon Server on the local network, or uses the Core address set in Loom. Manual connects to the host below, for a Core that discovery can't reach (Tailscale, another subnet)"
        options: [
            { label: "Auto-discover", value: "discovery" },
            { label: "Manual host", value: "manual" }
        ]
        defaultValue: "discovery"
    }

    StringSetting {
        settingKey: "manualHost"
        label: "Manual host"
        description: "Roon Server IP or hostname, host:port works too (manual mode only)"
        placeholder: "192.168.0.10"
        defaultValue: ""
    }

    StringSetting {
        settingKey: "manualPort"
        label: "Manual port"
        description: "Roon Server API port (usually 9330)"
        placeholder: "9330"
        defaultValue: "9330"
    }

    StringSetting {
        settingKey: "defaultZoneName"
        label: "Preferred zone"
        description: "Zone to select at startup (empty: remember the last one)"
        placeholder: "Living Room"
        defaultValue: ""
    }

    ToggleSetting {
        settingKey: "mprisEnabled"
        label: "MPRIS bridge"
        description: "Expose the selected zone as an MPRIS player (media keys, playerctl, DMS media widget)"
        defaultValue: true
    }

    // ---- Lyrics --------------------------------------------------------------------
    StyledText {
        width: parent.width
        topPadding: Theme.spacingM
        text: "Lyrics"
        font.pixelSize: Theme.fontSizeLarge
        font.weight: Font.Bold
        color: Theme.surfaceText
    }

    ToggleSetting {
        settingKey: "lyricsDisplayZone"
        label: "Lyrics from Roon"
        description: "Connects as a Roon web display (it shows up in Roon → Settings → Displays) so Roon sends the lyrics and waveform of what's playing. The lyrics come in as the \"Roon\" lyrics provider: switch it on and order it in Settings → Sound & media → Media player → Lyrics providers. Toggling restarts the bridge."
        defaultValue: true
    }

    StyledText {
        width: parent.width
        visible: RoonService.lyricsDisplayEnabled && RoonService.paired
        text: RoonService.lyrics ? "Receiving lyrics for " + (RoonService.selectedZone ? RoonService.selectedZone.name : "the selected zone") : RoonService.sourceName + " has no lyrics for the current track"
        font.pixelSize: Theme.fontSizeSmall
        color: RoonService.lyrics ? Theme.primary : Theme.surfaceVariantText
        wrapMode: Text.WordWrap
    }

    // ---- Now playing ---------------------------------------------------------------
    StyledText {
        width: parent.width
        topPadding: Theme.spacingM
        text: "Now playing"
        font.pixelSize: Theme.fontSizeLarge
        font.weight: Font.Bold
        color: Theme.surfaceText
    }

    SelectionSetting {
        settingKey: "seekStyle"
        label: "Seek bar style"
        description: "Spectrum draws Roon's waveform of the track (needs Lyrics from Roon, falls back to Wavy)"
        options: [
            { label: "Flat", value: "flat" },
            { label: "Wavy", value: "wavy" },
            { label: "Spectrum", value: "spectrum" }
        ]
        defaultValue: "spectrum"
    }

    // ---- Bar widget --------------------------------------------------------------
    StyledText {
        width: parent.width
        topPadding: Theme.spacingM
        text: "Bar widget"
        font.pixelSize: Theme.fontSizeLarge
        font.weight: Font.Bold
        color: Theme.surfaceText
    }

    SelectionSetting {
        settingKey: "pillSize"
        label: "Size"
        description: "Text width of the plain Roon widget (same scale as the built-in media widget)"
        options: root.sizeOptions
        defaultValue: "2"
    }

    SelectionSetting {
        settingKey: "pillClickOpens"
        label: "Click opens"
        description: "What clicking the widget opens"
        options: [
            { label: "Popout", value: "popout" },
            { label: "Roon dash tab", value: "dash" }
        ]
        defaultValue: "popout"
    }

    ToggleSetting {
        settingKey: "pillAdaptiveWidth"
        label: "Fit to title"
        description: "Shrink the widget when the title is shorter than the size limit"
        defaultValue: true
    }

    SelectionSetting {
        settingKey: "pillFormat"
        label: "Text format"
        options: [
            { label: "Title • Artist", value: "title-artist" },
            { label: "Artist – Title", value: "artist-title" },
            { label: "Title only", value: "title" }
        ]
        defaultValue: "title-artist"
    }

    SelectionSetting {
        settingKey: "pillIcon"
        label: "Bar icon"
        description: "Icon shown at the start of the pill"
        options: [
            { label: "None", value: "none" },
            { label: "Note", value: "note" },
            { label: "Roon logo", value: "logo" },
            { label: "Album art", value: "art" }
        ]
        defaultValue: "logo"
    }

    ToggleSetting {
        settingKey: "pillShowWhenIdle"
        label: "Show when idle"
        description: "Keep the widget visible while nothing is playing or Roon is unreachable"
        defaultValue: false
    }

    SelectionSetting {
        settingKey: "pillScrollMode"
        label: "Scroll action"
        description: "What the mouse wheel does over the widget"
        options: [
            { label: "Volume", value: "volume" },
            { label: "Change track", value: "song" },
            { label: "Nothing", value: "nothing" }
        ]
        defaultValue: "volume"
    }

    SliderSetting {
        settingKey: "wheelVolumeStep"
        label: "Scroll volume step"
        description: "Volume steps per mouse-wheel notch"
        defaultValue: 2
        minimum: 1
        maximum: 10
        unit: ""
    }

    // Sized variants: each becomes its own bar widget ("Roon: <name>") so
    // different bars can use different sizes, like the built-in media widget.
    StyledText {
        width: parent.width
        topPadding: Theme.spacingS
        text: "Sized variants"
        font.pixelSize: Theme.fontSizeMedium
        font.weight: Font.Medium
        color: Theme.surfaceText
    }

    StyledText {
        width: parent.width
        text: "Add a variant to get an extra \"Roon: <name>\" widget in the DankBar widget list with its own size."
        font.pixelSize: Theme.fontSizeSmall
        color: Theme.surfaceVariantText
        wrapMode: Text.WordWrap
    }

    Column {
        width: parent.width
        spacing: Theme.spacingXS

        Repeater {
            model: root.variantsModel

            delegate: Rectangle {
                required property var model
                width: parent.width
                height: 40
                radius: Theme.cornerRadius
                color: Theme.surfaceContainerHigh

                Row {
                    anchors.fill: parent
                    anchors.leftMargin: Theme.spacingM
                    anchors.rightMargin: Theme.spacingXS
                    spacing: Theme.spacingS

                    StyledText {
                        anchors.verticalCenter: parent.verticalCenter
                        width: parent.width - 120 - 32 - Theme.spacingS * 2
                        text: "Roon: " + model.name
                        font.pixelSize: Theme.fontSizeMedium
                        color: Theme.surfaceText
                        elide: Text.ElideRight
                    }

                    StyledText {
                        anchors.verticalCenter: parent.verticalCenter
                        width: 120
                        horizontalAlignment: Text.AlignRight
                        text: root.sizeLabel(model.pillSize)
                        font.pixelSize: Theme.fontSizeSmall
                        color: Theme.surfaceVariantText
                    }

                    DActionButton {
                        anchors.verticalCenter: parent.verticalCenter
                        iconName: "delete"
                        buttonSize: 32
                        iconSize: Theme.iconSize - 4
                        onClicked: root.removeVariant(model.id)
                    }
                }
            }
        }
    }

    Row {
        width: parent.width
        spacing: Theme.spacingS

        DTextField {
            id: nameInput
            anchors.verticalCenter: parent.verticalCenter
            width: parent.width - sizePicker.width - addButton.width - Theme.spacingS * 2
            placeholderText: "Variant name (e.g. Compact)"
        }

        DDropdown {
            id: sizePicker
            anchors.verticalCenter: parent.verticalCenter
            property string sizeValue: "0"
            compactMode: true
            dropdownWidth: 130
            options: root.sizeOptions.map(o => o.label)
            currentValue: root.sizeLabel(sizeValue)
            onValueChanged: value => {
                const o = root.sizeOptions.find(x => x.label === value);
                if (o)
                    sizeValue = o.value;
            }
        }

        DButton {
            id: addButton
            anchors.verticalCenter: parent.verticalCenter
            text: "Add"
            iconName: "add"
            onClicked: {
                const name = nameInput.text.trim() || root.sizeLabel(sizePicker.sizeValue);
                root.createVariant(name, { pillSize: sizePicker.sizeValue });
                nameInput.text = "";
            }
        }
    }

    // ---- Desktop widget ----------------------------------------------------------
    StyledText {
        width: parent.width
        topPadding: Theme.spacingM
        text: "Desktop widget"
        font.pixelSize: Theme.fontSizeLarge
        font.weight: Font.Bold
        color: Theme.surfaceText
    }

    SliderSetting {
        settingKey: "desktopOpacity"
        label: "Background opacity"
        defaultValue: 80
        minimum: 0
        maximum: 100
        unit: "%"
    }

    ToggleSetting {
        settingKey: "desktopForceSquare"
        label: "Album art only"
        description: "Show just the album art as a tile"
        defaultValue: false
    }

    // ---- Roon app ------------------------------------------------------------------
    StyledText {
        width: parent.width
        topPadding: Theme.spacingM
        text: "Roon app"
        font.pixelSize: Theme.fontSizeLarge
        font.weight: Font.Bold
        color: Theme.surfaceText
    }

    SelectionSetting {
        settingKey: "roonAppChoice"
        label: "Open with"
        description: "The app \"Open\" focuses or launches. Auto prefers Loom when it's installed."
        options: [
            { label: "Auto", value: "auto" },
            { label: "Loom", value: "loom" },
            { label: "Roon (Bottles)", value: "roon" }
        ]
        defaultValue: "auto"
    }

    StyledText {
        width: parent.width
        text: {
            if (RoonService.arcMode)
                return RoonService.useLoom ? "Showing ARC: \"Open\" brings up Loom ARC." : "Loom ARC isn't installed (no arcd).";
            if (RoonService.useLoom)
                return "Loom found. \"Open\" brings it up on the zone selected here.";
            if (RoonService.appChoice === "loom")
                return "Loom isn't installed (no loomd), so \"Open\" is hidden.";
            if (RoonService.roonInstalled)
                return "Roon desktop app found in Bottles" + (RoonService.bottlesKind === "flatpak" ? " (Flatpak)" : "") + ". \"Open in Roon\" focuses or launches it.";
            if (RoonService.bottlesKind !== "none")
                return "Bottles is installed but no Roon bottle was found. \"Set up Roon in Bottles\" creates the bottle and opens Bottles, where Install Programs → Roon applies the official Roon installer manifest (.NET Desktop 10 + Roon).";
            return "Neither Loom nor Roon in Bottles was found, so \"Open\" is hidden. Install Loom, or Roon into a Bottles bottle named \"Roon\".";
        }
        font.pixelSize: Theme.fontSizeSmall
        color: Theme.surfaceVariantText
        wrapMode: Text.WordWrap
    }

    Row {
        spacing: Theme.spacingS

        DButton {
            visible: RoonService.roonAppAvailable
            text: "Open " + RoonService.appName
            iconName: "open_in_new"
            onClicked: RoonService.openRoonApp()
        }

        DButton {
            visible: !RoonService.useLoom && RoonService.bottlesKind !== "none" && !RoonService.roonInstalled
            text: "Set up Roon in Bottles"
            iconName: "download"
            onClicked: RoonService.installRoonApp()
        }

        DButton {
            text: "Re-detect"
            iconName: "refresh"
            onClicked: RoonService.detectRoonApp()
        }
    }

    StringSetting {
        settingKey: "roonWindowTitle"
        label: "Roon window title"
        description: "\"Open in Roon\" focuses the window with this title if it exists"
        placeholder: "Roon"
        defaultValue: "Roon"
    }

    StringSetting {
        settingKey: "roonAppCommand"
        label: "Launch command override"
        description: "Leave empty to use Bottles (auto-detected)"
        placeholder: "bottles-cli run -p Roon -b Roon"
        defaultValue: ""
    }
}
