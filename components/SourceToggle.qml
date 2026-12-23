import QtQuick
import qs.DCommon.Widgets
import "../services"

// Roon | ARC: which one the plugin shows. Only there while both can be used.
DButtonGroup {
    size: "small"
    visible: RoonService.bothSources
    model: ["Roon", "ARC"]
    currentIndex: RoonService.arcMode ? 1 : 0
    onSelectionChanged: (index, selected) => {
        if (selected)
            RoonService.setSource(index === 1 ? "arc" : "roon");
    }
}
