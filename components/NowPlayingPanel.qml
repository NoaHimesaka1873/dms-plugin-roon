import QtQuick
import qs.Common
import qs.DCommon.Widgets
import "../services"

// Now playing for a resizable area (the dash tab widget). The transport row and
// the seek bar always run full width along the bottom, the transport centred on
// the card. Above them, either the art sits on the left with the text beside it,
// or art and text stack like Roon's own now playing screen, whichever leaves the
// bigger art.
Item {
    id: root

    property color textColor: Theme.surfaceText
    property color mutedColor: Theme.surfaceVariantText
    property color accentColor: RoonService.accent

    readonly property real gap: Theme.spacingM
    readonly property real sideMinWidth: 220
    readonly property real playSize: Math.min(width, height) >= 300 ? 56 : 40
    readonly property bool medium: playSize >= 52
    readonly property bool quickActions: RoonService.loomConnected && RoonService.hasTrack
    readonly property real bottomHeight: transport.implicitHeight + gap + seek.implicitHeight
    readonly property real topHeight: height - bottomHeight - gap
    // Text height for a one-line title with the zone line and the quick actions row, so the layout choice doesn't
    // depend on the layout it picks.
    readonly property real infoEstimate: (Theme.fontSizeXLarge + Theme.fontSizeLarge + Theme.fontSizeMedium) * 1.35 + Theme.spacingXXS * 3
        + (RoonService.selectedZone ? Theme.fontSizeSmall * 1.35 + Theme.spacingXS : 0)
        + (quickActions ? actions.height + Theme.spacingXS : 0)
    readonly property real stackedArt: Math.min(width, topHeight - infoEstimate - gap)
    readonly property real besideArt: Math.min(topHeight, width - sideMinWidth - gap * 1.5)
    readonly property bool vertical: stackedArt > besideArt
    readonly property real artSize: {
        if (!RoonService.hasTrack)
            return 0;
        const s = vertical ? Math.min(stackedArt, topHeight - info.implicitHeight - gap) : besideArt;
        return s >= 96 ? Math.floor(s) : 0;
    }
    // Height the content actually needs; any leftover is split above and below.
    readonly property real blockHeight: vertical ? (art.visible ? artSize + gap : 0) + info.implicitHeight : Math.max(artSize, info.implicitHeight)
    readonly property real contentHeight: Math.min(blockHeight, topHeight) + gap + bottomHeight
    readonly property real contentTop: Math.max(0, (height - contentHeight) / 2)

    RoonArt {
        id: art
        x: root.vertical ? (root.width - width) / 2 : 0
        y: root.contentTop
        width: root.artSize
        height: width
        radius: Theme.cornerRadius + 4
        visible: width > 0
        source: RoonService.nowPlayingArtUrl(root.artSize > 256 ? 800 : 512)
        MouseArea {
            anchors.fill: parent
            enabled: RoonService.useLoom && RoonService.hasTrack
            cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
            onClicked: {
                const ak = RoonService.loomNowPlaying.albumKey;
                RoonService.openLoom(ak ? { album: ak } : { page: "nowplaying" });
            }
        }
    }

    Item {
        id: side
        x: root.vertical || !art.visible ? 0 : art.width + root.gap * 1.5
        y: root.vertical ? root.contentTop + (art.visible ? art.height + root.gap : 0) : root.contentTop
        width: root.width - x
        // Never into the transport row: what doesn't fit is cut at the bottom (the quick actions go first).
        height: Math.max(0, Math.min(info.implicitHeight, root.contentTop + Math.min(root.blockHeight, root.topHeight) - y))
        clip: info.implicitHeight > height

        Column {
            id: info
            width: parent.width
            spacing: Theme.spacingXXS

            StyledText {
                width: parent.width
                horizontalAlignment: root.vertical ? Text.AlignHCenter : Text.AlignLeft
                text: RoonService.hasTrack ? RoonService.title : (RoonService.selectedZone ? "Nothing playing" : "No zone selected")
                font.pixelSize: root.vertical ? Theme.fontSizeXLarge : Theme.fontSizeXXLarge
                font.weight: Font.Bold
                color: root.textColor
                elide: Text.ElideRight
                wrapMode: Text.WrapAtWordBoundaryOrAnywhere
                maximumLineCount: 2
            }

            StyledText {
                width: parent.width
                horizontalAlignment: root.vertical ? Text.AlignHCenter : Text.AlignLeft
                text: RoonService.artist
                visible: text.length > 0
                font.pixelSize: Theme.fontSizeLarge
                color: root.textColor
                elide: Text.ElideRight
                wrapMode: Text.NoWrap
                maximumLineCount: 1
            }

            StyledText {
                width: parent.width
                horizontalAlignment: root.vertical ? Text.AlignHCenter : Text.AlignLeft
                text: RoonService.album
                visible: text.length > 0
                font.pixelSize: Theme.fontSizeMedium
                color: root.mutedColor
                elide: Text.ElideRight
                wrapMode: Text.NoWrap
                maximumLineCount: 1
            }

            Item {
                width: parent.width
                height: zoneText.implicitHeight + Theme.spacingXS
                visible: RoonService.selectedZone !== null

                Row {
                    x: root.vertical ? Math.max(0, (parent.width - width) / 2) : 0
                    y: Theme.spacingXS
                    width: Math.min(parent.width, zoneIcon.width + spacing + zoneText.implicitWidth)
                    spacing: Theme.spacingXS

                    DIcon {
                        id: zoneIcon
                        anchors.verticalCenter: parent.verticalCenter
                        name: "speaker"
                        size: Theme.iconSizeSmall
                        color: root.accentColor
                    }

                    StyledText {
                        id: zoneText
                        anchors.verticalCenter: parent.verticalCenter
                        width: parent.width - zoneIcon.width - parent.spacing
                        // Zone, the track's format and the signal path quality ("High quality", "Lossless", ...; loomd
                        // sends no label while the path is inactive).
                        text: {
                            const z = RoonService.selectedZone ? RoonService.selectedZone.name : "";
                            const fmt = RoonService.loomConnected ? (RoonService.loomNowPlaying.format || "") : "";
                            const q = RoonService.loomConnected && RoonService.loomSignalPath ? (RoonService.loomSignalPath.label || "") : "";
                            return [z, fmt, q].filter(s => s !== "").join(" · ");
                        }
                        font.pixelSize: Theme.fontSizeSmall
                        color: root.accentColor
                        elide: Text.ElideRight
                        wrapMode: Text.NoWrap
                        maximumLineCount: 1
                    }
                }
            }

            // Internal-protocol quick actions when Loom is connected: heart, Listen Later and MUSE stay put, and MUSE's
            // presets follow in one row that scrolls sideways (wheel or drag) when it doesn't fit, the active one in view.
            Item {
                width: parent.width
                height: actions.height + Theme.spacingXS
                visible: root.quickActions

                Row {
                    id: actions
                    y: Theme.spacingXS
                    x: root.vertical ? Math.max(0, (parent.width - width) / 2) : 0
                    height: 32
                    spacing: Theme.spacingXS

                    DIconButton {
                        id: heartButton
                        anchors.verticalCenter: parent.verticalCenter
                        size: "xs"
                        iconName: "favorite"
                        checkable: true
                        checked: !!RoonService.loomNowPlaying.favorite
                        iconFilled: checked
                        iconColor: checked ? root.accentColor : root.mutedColor
                        Accessible.name: checked ? "Remove from favourites" : "Add to favourites"
                        onClicked: RoonService.toggleFavorite()
                    }
                    DIconButton {
                        anchors.verticalCenter: parent.verticalCenter
                        size: "xs"
                        iconName: "schedule"
                        iconColor: RoonService.loomNowPlaying.listenLater ? root.accentColor : root.mutedColor
                        Accessible.name: "Add to Listen Later"
                        onClicked: RoonService.addListenLater()
                    }
                    DIconButton {
                        id: museButton
                        anchors.verticalCenter: parent.verticalCenter
                        size: "xs"
                        iconName: "tune"
                        checkable: true
                        checked: !!RoonService.loomDsp.enabled
                        iconColor: checked ? root.accentColor : root.mutedColor
                        Accessible.name: "MUSE DSP"
                        onClicked: {
                            if (!RoonService.loomDsp.supported)
                                RoonService.loadDsp();
                            else
                                RoonService.setDspEnabled(!RoonService.loomDsp.enabled);
                        }
                    }

                    Flickable {
                        id: presets
                        anchors.verticalCenter: parent.verticalCenter
                        // What's left of the column after the three buttons.
                        width: Math.max(0, Math.min(contentWidth, actions.parent.width - (museButton.x + museButton.width + actions.spacing)))
                        height: 28
                        visible: presetRepeater.count > 0
                        contentWidth: presetRow.implicitWidth
                        contentHeight: height
                        clip: true
                        interactive: contentWidth > width
                        flickableDirection: Flickable.HorizontalFlick
                        boundsBehavior: Flickable.StopAtBounds

                        function revealActive() {
                            for (let i = 0; i < presetRepeater.count; i++) {
                                const chip = presetRepeater.itemAt(i);
                                if (!chip || !chip.active)
                                    continue;
                                const maxX = Math.max(0, contentWidth - width);
                                if (chip.x < contentX || chip.width > width)   // a chip wider than the row shows its start
                                    contentX = Math.min(maxX, chip.x);
                                else if (chip.x + chip.width > contentX + width)
                                    contentX = Math.min(maxX, chip.x + chip.width - width);
                                return;
                            }
                        }
                        onWidthChanged: Qt.callLater(revealActive)
                        onContentWidthChanged: Qt.callLater(revealActive)
                        Connections {
                            target: RoonService
                            function onLoomDspChanged() { Qt.callLater(presets.revealActive); }
                        }

                        // A mouse wheel scrolls the row sideways (a horizontal Flickable ignores vertical wheel turns).
                        WheelHandler {
                            enabled: presets.interactive
                            onWheel: event => {
                                const d = event.angleDelta.y !== 0 ? event.angleDelta.y : event.angleDelta.x;
                                presets.contentX = Math.max(0, Math.min(presets.contentWidth - presets.width, presets.contentX - d / 2));
                                event.accepted = true;
                            }
                        }

                        Row {
                            id: presetRow
                            height: parent.height
                            spacing: Theme.spacingXS

                            Repeater {
                                id: presetRepeater
                                model: (RoonService.loomDsp && RoonService.loomDsp.presets) ? RoonService.loomDsp.presets : []
                                delegate: Rectangle {
                                    required property var modelData
                                    readonly property bool active: modelData.name === (RoonService.loomDsp.activePreset || "")
                                    anchors.verticalCenter: parent.verticalCenter
                                    implicitHeight: 28
                                    implicitWidth: presetLabel.implicitWidth + 20
                                    radius: height / 2
                                    color: active ? RoonService.accentContainer : Theme.withAlpha(root.textColor, 0.10)

                                    StyledText {
                                        id: presetLabel
                                        anchors.centerIn: parent
                                        text: modelData.name || ""
                                        font.pixelSize: Theme.fontSizeSmall
                                        font.weight: active ? Font.DemiBold : Font.Medium
                                        color: active ? RoonService.onAccentContainer : root.textColor
                                        wrapMode: Text.NoWrap
                                    }

                                    MouseArea {
                                        anchors.fill: parent
                                        cursorShape: Qt.PointingHandCursor
                                        onClicked: RoonService.loadDspPreset(modelData.oid)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Full width under the art and text, so play sits in the middle of the card and the seek bar.
    TransportControls {
        id: transport
        width: root.width
        y: root.contentTop + Math.min(root.blockHeight, root.topHeight) + root.gap
        playSize: root.playSize
        contentColor: root.textColor
        showModes: width >= (root.medium ? 330 : 250)
    }

    SeekBar {
        id: seek
        width: parent.width
        y: transport.y + transport.height + root.gap
        waveHeight: 32
        accentColor: root.accentColor
        labelColor: root.mutedColor
    }
}
