import type { SVGProps } from "react";
import * as paths from "./mingcute-paths";

export type IconProps = SVGProps<SVGSVGElement>;
export type IconComponent = (props: IconProps) => React.JSX.Element;

function icon(d: string) {
  return function Icon(props: IconProps) {
    return (
      <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
        <path d={d} />
      </svg>
    );
  };
}

export function LoaderCircleIcon(props: IconProps) {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d={paths.LoaderCircleTrackPath} opacity=".1" />
      <path d={paths.LoaderCirclePath} />
    </svg>
  );
}

export function PinOffIcon(props: IconProps) {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d={paths.PinPath} />
      <path d="M3 3l18 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export const ArrowDownIcon = icon(paths.ArrowDownPath);
export const ArrowLeftIcon = icon(paths.ArrowLeftPath);
export const ArrowUpIcon = icon(paths.ArrowUpPath);
export const ArrowUpCircleIcon = icon(paths.ArrowUpCirclePath);
export const BanIcon = icon(paths.BanPath);
export const BellIcon = icon(paths.BellPath);
export const BellOffIcon = icon(paths.BellOffPath);
export const BotIcon = icon(paths.BotPath);
export const BrainIcon = icon(paths.BrainPath);
export const CableIcon = icon(paths.CablePath);
export const CalendarClockIcon = icon(paths.CalendarClockPath);
export const ChartColumnIcon = icon(paths.ChartColumnPath);
export const CheckIcon = icon(paths.CheckPath);
export const ChevronDownIcon = icon(paths.ChevronDownPath);
export const ChevronLeftIcon = icon(paths.ChevronLeftPath);
export const ChevronRightIcon = icon(paths.ChevronRightPath);
export const ChevronUpIcon = icon(paths.ChevronUpPath);
export const CircleAlertIcon = icon(paths.CircleAlertPath);
export const CircleCheckIcon = icon(paths.CircleCheckPath);
export const CircleDashedIcon = icon(paths.CircleDashedPath);
export const CircleFadingArrowUpIcon = icon(paths.CircleFadingArrowUpPath);
export const CircleStopIcon = icon(paths.CircleStopPath);
export const CircleXIcon = icon(paths.CircleXPath);
export const ClipboardPasteIcon = icon(paths.ClipboardPastePath);
export const CloudIcon = icon(paths.CloudPath);
export const CopyIcon = icon(paths.CopyPath);
export const CornerDownRightIcon = icon(paths.CornerDownRightPath);
export const CpuIcon = icon(paths.CpuPath);
export const CrownIcon = icon(paths.CrownPath);
export const DatabaseIcon = icon(paths.DatabasePath);
export const DicesIcon = icon(paths.DicesPath);
export const DownloadIcon = icon(paths.DownloadPath);
export const ExternalLinkIcon = icon(paths.ExternalLinkPath);
export const EyeIcon = icon(paths.EyePath);
export const EyeOffIcon = icon(paths.EyeOffPath);
export const FileIcon = icon(paths.FilePath);
export const FilePenIcon = icon(paths.FilePenPath);
export const FilePlusIcon = icon(paths.FilePlusPath);
export const FileTextIcon = icon(paths.FileTextPath);
export const FileUpIcon = icon(paths.FileUpPath);
export const FolderIcon = icon(paths.FolderPath);
export const FolderOpenIcon = icon(paths.FolderOpenPath);
export const FolderSearchIcon = icon(paths.FolderSearchPath);
export const GlobeIcon = icon(paths.GlobePath);
export const HardDriveIcon = icon(paths.HardDrivePath);
export const HashIcon = icon(paths.HashPath);
export const HistoryIcon = icon(paths.HistoryPath);
export const HourglassIcon = icon(paths.HourglassPath);
export const InfoIcon = icon(paths.InfoPath);
export const KeyRoundIcon = icon(paths.KeyRoundPath);
export const KeyboardIcon = icon(paths.KeyboardPath);
export const LaptopIcon = icon(paths.LaptopPath);
export const LayoutGridIcon = icon(paths.LayoutGridPath);
export const LayoutTemplateIcon = icon(paths.LayoutTemplatePath);
export const LifeBuoyIcon = icon(paths.LifeBuoyPath);
export const LinuxIcon = icon(paths.LinuxPath);
export const MailIcon = icon(paths.MailPath);
export const MailCheckIcon = icon(paths.MailCheckPath);
export const MessageCircleIcon = icon(paths.MessageCirclePath);
export const MessageSquarePlusIcon = icon(paths.MessageSquarePlusPath);
export const MicIcon = icon(paths.MicPath);
export const MicOffIcon = icon(paths.MicOffPath);
export const MinusIcon = icon(paths.MinusPath);
export const MonitorIcon = icon(paths.MonitorPath);
export const MonitorCogIcon = icon(paths.MonitorCogPath);
export const PanelLeftCloseIcon = icon(paths.PanelLeftClosePath);
export const PanelLeftOpenIcon = icon(paths.PanelLeftOpenPath);
export const PaperclipIcon = icon(paths.PaperclipPath);
export const PauseIcon = icon(paths.PausePath);
export const PencilIcon = icon(paths.PencilPath);
export const PhoneIcon = icon(paths.PhonePath);
export const PhoneOffIcon = icon(paths.PhoneOffPath);
export const PinIcon = icon(paths.PinPath);
export const PlayIcon = icon(paths.PlayPath);
export const PlayFilledIcon = icon(paths.PlayFilledPath);
export const PlugIcon = icon(paths.PlugPath);
export const PlusIcon = icon(paths.PlusPath);
export const QrCodeIcon = icon(paths.QrCodePath);
export const RefreshCwIcon = icon(paths.RefreshCwPath);
export const SearchIcon = icon(paths.SearchPath);
export const SendIcon = icon(paths.SendPath);
export const ServerIcon = icon(paths.ServerPath);
export const ServerCogIcon = icon(paths.ServerCogPath);
export const SettingsIcon = icon(paths.SettingsPath);
export const Settings2Icon = icon(paths.Settings2Path);
export const Share2Icon = icon(paths.Share2Path);
export const ShieldAlertIcon = icon(paths.ShieldAlertPath);
export const ShuffleIcon = icon(paths.ShufflePath);
export const SignpostIcon = icon(paths.SignpostPath);
export const SmartphoneIcon = icon(paths.SmartphonePath);
export const SparklesIcon = icon(paths.SparklesPath);
export const SquareIcon = icon(paths.SquarePath);
export const SquareTerminalIcon = icon(paths.SquareTerminalPath);
export const TerminalIcon = icon(paths.TerminalPath);
export const Trash2Icon = icon(paths.Trash2Path);
export const TriangleAlertIcon = icon(paths.TriangleAlertPath);
export const UploadIcon = icon(paths.UploadPath);
export const UserIcon = icon(paths.UserPath);
export const UsersIcon = icon(paths.UsersPath);
export const WifiOffIcon = icon(paths.WifiOffPath);
export const WrenchIcon = icon(paths.WrenchPath);
export const XIcon = icon(paths.XPath);
export const ZapIcon = icon(paths.ZapPath);
