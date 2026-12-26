"use client";
import { Check, ClipboardCopy } from "lucide-react";
import DiscordPreview from "@/components/Json/Embed";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import Discord from "@/components/ui/discord";
import { Label } from "@/components/ui/label";

export function JsonPreviewButtons({
  idSuffix = "",
  settings,
  updateSetting,
  copyToClipboard,
  isCopied,
  className = "",
}: {
  idSuffix?: string;
  settings: EgFreeSettings;
  updateSetting: <T extends keyof EgFreeSettings>(
    key: T,
    value: EgFreeSettings[T],
  ) => void;
  copyToClipboard: () => void;
  isCopied: boolean;
  className?: string;
}) {
  return (
    <div className={`flex flex-col sm:flex-row gap-2 w-full ${className}`}>
      <Button
        onClick={copyToClipboard}
        className="w-full sm:flex-1 sm:min-w-0 inline-flex items-center justify-center gap-1.5 leading-none"
        variant="outline"
        size="default"
      >
        {isCopied ? (
          <Check className="size-4 shrink-0 text-primary" />
        ) : (
          <ClipboardCopy className="size-4 shrink-0" />
        )}
        <span>Copy JSON</span>
      </Button>
      <Label
        htmlFor={`discord${idSuffix}`}
        className={`relative w-full sm:flex-1 sm:min-w-0 flex h-8 border transition-all items-center justify-center gap-2 rounded-lg cursor-pointer text-sm font-medium select-none leading-none ${
          settings.showDiscordPreview
            ? "bg-[#5865F2] hover:bg-[#4752C4] text-white border-transparent"
            : "border-border dark:border-input dark:bg-input/30 bg-background text-foreground hover:bg-muted hover:text-foreground"
        }`}
      >
        <Discord
          className={`size-4 shrink-0 ${
            settings.showDiscordPreview ? "text-white" : "text-[#5865F2]"
          }`}
        />
        <span>Discord Preview</span>
        <Checkbox
          id={`discord${idSuffix}`}
          checked={settings.showDiscordPreview}
          onCheckedChange={(checked) => {
            updateSetting("showDiscordPreview", checked as boolean);
          }}
          className="pointer-events-none shadow-none hidden"
        />
      </Label>
    </div>
  );
}

export default function JsonPreviewContent({
  idSuffix = "",
  jsonData,
  settings,
  updateSetting,
  copyToClipboard,
  isCopied,
  games,
  checkoutLink,
  parsedMobileGames,
  inlineButtons = true,
}: {
  idSuffix?: string;
  jsonData: object;
  settings: EgFreeSettings;
  updateSetting: <T extends keyof EgFreeSettings>(
    key: T,
    value: EgFreeSettings[T],
  ) => void;
  copyToClipboard: () => void;
  isCopied: boolean;
  games: Game;
  checkoutLink: string;
  parsedMobileGames: MobileGame[];
  inlineButtons?: boolean;
}) {
  const activeMobile = parsedMobileGames.filter(
    (g) => !g.promoEndDate || new Date(g.promoEndDate) > new Date(),
  );
  return (
    <div className="flex flex-col min-h-full w-full">
      {inlineButtons && (
        <JsonPreviewButtons
          idSuffix={idSuffix}
          settings={settings}
          updateSetting={updateSetting}
          copyToClipboard={copyToClipboard}
          isCopied={isCopied}
          className={`p-3 border-b border-border bg-background ${settings.showDiscordPreview ? "" : "pt-0"}`}
        />
      )}
      <div className={`flex-1 w-full ${settings.showDiscordPreview ? "" : "p-3"}`}>
        {settings.showDiscordPreview ? (
          <div className="w-full overflow-hidden">
            <DiscordPreview
              games={games}
              settings={settings}
              checkoutLink={checkoutLink}
              parsedMobileGames={activeMobile}
            />
          </div>
        ) : (
          <pre className="w-full rounded-lg border border-border bg-muted/40 p-4 overflow-auto text-xs whitespace-pre-wrap break-all font-mono">
            {JSON.stringify(jsonData, null, 2)}
          </pre>
        )}
      </div>
    </div>
  );
}
