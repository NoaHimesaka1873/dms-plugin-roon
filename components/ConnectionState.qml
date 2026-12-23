import QtQuick
import qs.Common
import qs.DCommon.Widgets
import "../services"

// Shown instead of the player while the bridge is not paired with a core (or, for ARC, while Loom ARC isn't ready).
Item {
    id: root

    readonly property string state_: RoonService.connectionState
    readonly property bool crashed: RoonService.bridgeState === "crashed" || RoonService.bridgeState === "stopped"

    readonly property string icon: {
        if (crashed)
            return "error";
        if (state_ === "unauthorized")
            return "extension";
        if (state_ === "signed_out")
            return "account_circle";
        if (state_ === "no_core")
            return "dns";
        if (RoonService.arcMode && state_ === "starting")
            return "hourglass_top";
        if (state_ === "discovering" || state_ === "starting")
            return "radar";
        return "cloud_off";
    }

    readonly property string headline: {
        if (crashed)
            return "Roon bridge is not running";
        if (state_ === "unauthorized")
            return "Enable " + RoonService.extensionName + " in Roon";
        if (state_ === "signed_out")
            return "Sign in to ARC";
        if (state_ === "no_core")
            return "Choose a Roon Server";
        if (RoonService.arcMode)
            return state_ === "starting" ? "Starting Loom ARC…" : "Loom ARC isn't installed";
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
        if (state_ === "signed_out")
            return "Open Loom ARC and sign in with your Roon account.";
        if (state_ === "no_core")
            return "Open Loom ARC and pick the Roon Server it should use.";
        if (RoonService.arcMode)
            return state_ === "starting" ? "This takes a moment." : "ARC plays through Loom ARC (package arcd) on this machine.";
        if (state_ === "discovering" || state_ === "starting")
            return RoonService.statusMessage || "Waiting for a Roon Server on the local network.";
        return RoonService.statusMessage || "Retrying automatically. Start Roon Server, or check the manual host in the plugin settings.";
    }

    readonly property bool needsLoomArc: state_ === "signed_out" || state_ === "no_core"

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
                visible: (root.state_ === "unauthorized" && (RoonService.useLoom || RoonService.roonInstalled)) || root.needsLoomArc
                text: "Open " + (RoonService.useLoom ? RoonService.appName : "Roon")
                iconName: "open_in_new"
                onClicked: RoonService.arcMode ? RoonService.openLoom() : RoonService.useLoom ? RoonService.openLoom({ page: "settings" }) : RoonService.openRoonDesktop()
            }

            DButton {
                visible: !root.needsLoomArc || root.crashed
                text: root.crashed ? "Start bridge" : "Retry"
                iconName: "refresh"
                onClicked: RoonService.restartBridge()
            }
        }
    }
}
