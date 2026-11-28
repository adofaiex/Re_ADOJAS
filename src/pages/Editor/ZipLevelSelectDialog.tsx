import { FileText, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n/context"

export interface ZipLevelOption {
  path: string
  size: number
}

export interface ZipLevelSelectDialogProps {
  isOpen: boolean
  isDark: boolean
  options: ZipLevelOption[]
  onSelect: (path: string) => void
  onCancel: () => void
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ""
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

export function ZipLevelSelectDialog({
  isOpen,
  isDark,
  options,
  onSelect,
  onCancel,
}: ZipLevelSelectDialogProps) {
  const { t } = useI18n()
  if (!isOpen) return null

  const cardBg = isDark ? "bg-slate-800" : "bg-white"
  const headBorder = isDark ? "border-slate-700" : "border-slate-200"
  const titleColor = isDark ? "text-white" : "text-slate-900"
  const bodyColor = isDark ? "text-slate-400" : "text-slate-600"
  const rowBg = isDark ? "bg-slate-700/40 hover:bg-slate-700" : "bg-slate-100 hover:bg-slate-200"
  const rowText = isDark ? "text-slate-200" : "text-slate-800"

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onCancel} />
      <div className={`relative w-full max-w-lg mx-4 rounded-xl shadow-2xl overflow-hidden ${cardBg}`}>
        <div className={`px-6 py-4 border-b ${headBorder} flex items-start justify-between gap-3`}>
          <div>
            <h3 className={`text-lg font-semibold ${titleColor}`}>{t("editor.zipDialog.title")}</h3>
            <p className={`text-xs mt-1 ${bodyColor}`}>{t("editor.zipDialog.hint")}</p>
          </div>
          <Button variant="ghost" size="icon" onClick={onCancel} title={t("editor.zipDialog.cancel")}>
            <X className="w-4 h-4" />
          </Button>
        </div>

        <div className="px-4 py-4 max-h-[55vh] overflow-y-auto flex flex-col gap-2">
          {options.map((opt) => (
            <button
              key={opt.path}
              type="button"
              onClick={() => onSelect(opt.path)}
              className={`w-full flex items-center gap-3 px-3 py-3 rounded-lg text-left transition-colors ${rowBg}`}
            >
              <FileText className="w-4 h-4 shrink-0 text-blue-500" />
              <span className={`flex-1 min-w-0 text-sm font-medium truncate ${rowText}`} title={opt.path}>
                {opt.path}
              </span>
              {opt.size > 0 && (
                <span className={`text-xs shrink-0 ${bodyColor}`}>{formatSize(opt.size)}</span>
              )}
            </button>
          ))}
        </div>

        <div className={`px-6 py-4 border-t ${headBorder} flex justify-end`}>
          <Button variant="ghost" onClick={onCancel}>
            {t("editor.zipDialog.cancel")}
          </Button>
        </div>
      </div>
    </div>
  )
}
