import QtQuick
import qs.Common
import qs.DCommon.Widgets
import "../services"

// Shown instead of the player while the bridge is not paired with a core.
Item {
    id: root

    readonly property string state_: RoonService.connectionState
    readonly property bool crashed: RoonService.bridgeState === "crashed" || RoonService.bridgeState === "stopped"

    readonly property string icon: {
        if (crashed)
            return "error";
        if (state_ === "unauthorized")
            return "extension";
        if (state_ === "discovering" || state_ === "starting")
            return "radar";
        return "cloud_off";
    }

    readonly property string headline: {
        if (crashed)
            return "Roon bridge is not running";
        if (state_ === "unauthorized")
            return "Enable " + RoonService.extensionName + " in Roon";
        if (state_ === "discovering" || state_ === "starting")
            return "Looking for Roon Server…";
        return "Roon Server is offline";
    }

    readonly property string detail: {
        if (crashed)
            return "Check the shell log, then restart the bridge.";
        if (state_ === "unauthorized")
            return RoonService.useLoom
                ? "Found " + RoonService.coreName + ". Open Loom to auto-approve \"" + RoonService.extensionName + "\"."
                : "Found " + RoonService.coreName + ". Open Roon → Settings → Extensions and press Enable next to \"" + RoonService.extensionName + "\".";
        if (state_ === "discovering" || state_ === "starting")
            return RoonService.statusMessage || "Waiting for a Roon Server on the local network.";
        return RoonService.statusMessage || "Retrying automatically. Start Roon Server, or check the manual host in the plugin settings.";
    }

    Column {
        anchors.centerIn: parent
        width: parent.width - Theme.spacingXL * 2
        spacing: Theme.spacingM

        DIcon {
            anchors.horizontalCenter: parent.horizontalCenter
            name: root.icon
            size: 48
            color: root.crashed ? Theme.error : Theme.primary
        }

        StyledText {
            width: parent.width
            horizontalAlignment: Text.AlignHCenter
            text: root.headline
            font.pixelSize: Theme.fontSizeLarge
            font.weight: Font.Medium
            color: Theme.surfaceText
            wrapMode: Text.WordWrap
        }

        StyledText {
            width: parent.width
            horizontalAlignment: Text.AlignHCenter
            text: root.detail
            font.pixelSize: Theme.fontSizeSmall
            color: Theme.surfaceVariantText
            wrapMode: Text.WordWrap
        }

        Row {
            anchors.horizontalCenter: parent.horizontalCenter
            spacing: Theme.spacingS

            DButton {
                visible: root.state_ === "unauthorized" && (RoonService.useLoom || RoonService.roonInstalled)
                text: RoonService.useLoom ? "Open Loom" : "Open Roon"
                iconName: "open_in_new"
                onClicked: RoonService.useLoom ? RoonService.openLoom({ page: "settings" }) : RoonService.openRoonDesktop()
            }

            DButton {
                text: root.crashed ? "Start bridge" : "Retry"
                iconName: "refresh"
                onClicked: RoonService.restartBridge()
            }
        }
    }
}
