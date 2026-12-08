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
    readonly property real bottomHeight: transport.implicitHeight + gap + seek.implicitHeight
    readonly property real topHeight: height - bottomHeight - gap
    // Text height for a one-line title with the zone line, so the layout choice doesn't depend on the layout it picks.
    readonly property real infoEstimate: (Theme.fontSizeXLarge + Theme.fontSizeLarge + Theme.fontSizeMedium) * 1.35 + Theme.spacingXXS * 3
        + (RoonService.selectedZone ? Theme.fontSizeSmall * 1.35 * 2 + Theme.spacingXS + Theme.spacingXXS : 0)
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
                const ak = RoonService.loomSameZone ? RoonService.loomNowPlaying.albumKey : "";
                RoonService.openLoom(ak ? { album: ak } : { page: "nowplaying" });
            }
        }
    }

    Item {
        id: side
        x: root.vertical || !art.visible ? 0 : art.width + root.gap * 1.5
        // Beside a taller cover the text sits centred on it.
        y: root.vertical ? root.contentTop + (art.visible ? art.height + root.gap : 0)
                         : root.contentTop + Math.max(0, (root.artSize - info.implicitHeight) / 2)
        width: root.width - x
        // Never into the transport row: what doesn't fit is cut at the bottom.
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

            // The zone with its speaker icon, then the track's format and the signal path quality ("High quality",
            // "Lossless", ...; loomd sends no label while the path is inactive) on their own line, so a long zone name
            // (a hostname) never cuts them off.
            Column {
                width: parent.width
                topPadding: Theme.spacingXS
                spacing: Theme.spacingXXS
                visible: RoonService.selectedZone !== null

                Row {
                    x: root.vertical ? Math.max(0, (parent.width - width) / 2) : 0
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
                        text: RoonService.selectedZone ? RoonService.selectedZone.name : ""
                        font.pixelSize: Theme.fontSizeSmall
                        color: root.accentColor
                        elide: Text.ElideRight
                        wrapMode: Text.NoWrap
                        maximumLineCount: 1
                    }
                }

                StyledText {
                    // Under the zone name, past the icon.
                    x: root.vertical ? Math.max(0, (parent.width - width) / 2) : zoneIcon.width + Theme.spacingXS
                    width: Math.min(implicitWidth, parent.width - (root.vertical ? 0 : x))
                    visible: text.length > 0
                    text: {
                        const fmt = RoonService.loomSameZone ? (RoonService.loomNowPlaying.format || "") : "";
                        const q = RoonService.loomSameZone && RoonService.loomSignalPath ? (RoonService.loomSignalPath.label || "") : "";
                        return [fmt, q].filter(s => s !== "").join(" · ");
                    }
                    font.pixelSize: Theme.fontSizeSmall
                    color: root.mutedColor
                    elide: Text.ElideRight
                    wrapMode: Text.NoWrap
                    maximumLineCount: 1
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
