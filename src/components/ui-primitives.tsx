import type { SelectHTMLAttributes, SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

function StudioSvg({ className = 'w-3.5 h-3.5', children, ...props }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
      {...props}
    >
      {children}
    </svg>
  );
}

function ChevronDown(props: IconProps) {
  return (
    <StudioSvg {...props}>
      <path d="M4 6l4 4 4-4" />
    </StudioSvg>
  );
}

export function PanelLeftClose(props: IconProps) {
  return (
    <StudioSvg {...props}>
      <rect x="2" y="2.5" width="12" height="11" rx="1" />
      <path d="M6 2.5v11" />
      <path d="M11 6l-2 2 2 2" />
    </StudioSvg>
  );
}

export function PanelLeftOpen(props: IconProps) {
  return (
    <StudioSvg {...props}>
      <rect x="2" y="2.5" width="12" height="11" rx="1" />
      <path d="M6 2.5v11" />
      <path d="M9.5 6l2 2-2 2" />
    </StudioSvg>
  );
}

export function Search(props: IconProps) {
  return (
    <StudioSvg {...props}>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L13.5 13.5" />
    </StudioSvg>
  );
}

export function Play(props: IconProps) {
  return (
    <StudioSvg {...props}>
      <polygon points="4.5,3 12.5,8 4.5,13" />
    </StudioSvg>
  );
}

export function Download(props: IconProps) {
  return (
    <StudioSvg {...props}>
      <path d="M8 2.5v7.5" />
      <path d="M5 7.5l3 3 3-3" />
      <path d="M3 13h10" />
    </StudioSvg>
  );
}

export function Plus(props: IconProps) {
  return (
    <StudioSvg {...props}>
      <path d="M8 3.25v9.5" />
      <path d="M3.25 8h9.5" />
    </StudioSvg>
  );
}

export function X(props: IconProps) {
  return (
    <StudioSvg {...props}>
      <path d="M4 4l8 8" />
      <path d="M12 4l-8 8" />
    </StudioSvg>
  );
}

interface SelectFieldProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  size?: 'sm' | 'md';
  wrapperClassName?: string;
}

export function SelectField({
  size = 'sm',
  wrapperClassName = '',
  className = '',
  children,
  ...props
}: SelectFieldProps) {
  const heightClass = size === 'md' ? 'h-[32px]' : 'h-[28px]';
  const hasMaxWidth = /\bmax-w-/.test(wrapperClassName);
  return (
    <div className={`relative inline-flex flex-nowrap items-center ${hasMaxWidth ? '' : 'max-w-full'} ${wrapperClassName}`}>
      <select
        className={`appearance-none [-webkit-appearance:none] [background-image:none] w-full min-w-0 ${heightClass} py-0 pl-2.5 pr-7 border border-border-interactive bg-well hover:border-border-active rounded-ctrl font-mono text-[11px] leading-normal text-text-primary truncate whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors ${className}`}
        {...props}
      >
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2 inset-y-0 my-auto w-3.5 h-3.5 text-text-secondary" />
    </div>
  );
}
