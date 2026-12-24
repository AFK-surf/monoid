// The app's own icons (design/icons, most of them Invar's), as the web's own pages draw them. Only those these pages
// draw are here; another comes from its design/icons source when a page needs it.
import type { SVGProps } from "preact/compat";

/** An icon's props: its size (px), its line's weight, and whatever an <svg> takes. */
export type IconProps = Omit<SVGProps<SVGSVGElement>, "ref"> & { size?: number | string; strokeWidth?: number | string };

export function Svg({ size = 24, strokeWidth = 1.75, children, ...rest }: IconProps & { children: React.ReactNode }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...rest}>
      {children}
    </svg>
  );
}

export function Building(props: IconProps) {
  return <Svg {...props}><rect x="5" y="3" width="14" height="18" rx="2" /><path d="M9 7h1m4 0h1m-6 4h1m4 0h1m-5 10v-5h4v5" /></Svg>;
}

export function Boxes(props: IconProps) {
  return <Svg {...props}><path d="M4.33 7.78H7.4A1.916 1.916 0 0 1 9.32 9.7V14.3L9.37 14.49L9.51 14.63L9.7 14.68H14.3A1.916 1.916 0 0 1 16.22 16.6V19.67A1.916 1.916 0 0 1 14.3 21.58H4.33A1.916 1.916 0 0 1 2.42 19.67V9.7A1.916 1.916 0 0 1 4.33 7.78ZM2.42 14.68H9.32M9.32 14.68V21.58M16.6 2.42H19.67A1.916 1.916 0 0 1 21.58 4.33V7.4A1.916 1.916 0 0 1 19.67 9.32H16.6A1.916 1.916 0 0 1 14.68 7.4V4.33A1.916 1.916 0 0 1 16.6 2.42Z" /></Svg>;
}

export function Chart(props: IconProps) {
  return <Svg {...props}><path d="M7.13 3.17H16.88A3.956 3.956 0 0 1 20.83 7.13V16.88A3.956 3.956 0 0 1 16.88 20.83H7.13A3.956 3.956 0 0 1 3.17 16.88V7.13A3.956 3.956 0 0 1 7.13 3.17ZM7.69 16.31V12.56M12 16.31V7.69M16.31 16.31V10.31" /></Svg>;
}

export function Check(props: IconProps) {
  return <Svg {...props}><path d="M5.42 12.15L10.14 17.03L18.58 6.97" /></Svg>;
}

export function ChevronDown(props: IconProps) {
  return <Svg {...props}><path d="M18.58 8.9L12 15.1L5.42 8.9" /></Svg>;
}

export function ChevronLeft(props: IconProps) {
  return <Svg {...props}><path d="M15.1 18.58L8.9 12L15.1 5.42" /></Svg>;
}

export function ChevronRight(props: IconProps) {
  return <Svg {...props}><path d="M8.9 5.42L15.1 12L8.9 18.58" /></Svg>;
}

export function Close(props: IconProps) {
  return <Svg {...props}><path d="M5.42 5.42L18.58 18.58M18.58 5.42L5.42 18.58" /></Svg>;
}

export function Copy(props: IconProps) {
  return <Svg {...props}><path d="M4.5 15.58H4.13A1.706 1.706 0 0 1 2.42 13.88V4.88A2.456 2.456 0 0 1 4.88 2.42H13.88A1.706 1.706 0 0 1 15.58 4.13V4.5M10.88 8.42H19.13A2.456 2.456 0 0 1 21.58 10.88V19.13A2.456 2.456 0 0 1 19.13 21.58H10.88A2.456 2.456 0 0 1 8.42 19.13V10.88A2.456 2.456 0 0 1 10.88 8.42Z" /></Svg>;
}

export function Edit(props: IconProps) {
  return <Svg {...props}><path d="M2.45 20.31L3.78 14.63A1.033 1.033 0 0 1 4.05 14.14L15.48 2.72A1.033 1.033 0 0 1 16.94 2.72L21.28 7.06A1.033 1.033 0 0 1 21.28 8.52L9.82 19.99A1.033 1.033 0 0 1 9.43 20.21L3.69 21.55A1.033 1.033 0 0 1 2.72 21.28A1.033 1.033 0 0 1 2.45 20.31ZM12.7 6.35L17.65 11.3" /></Svg>;
}

export function Key(props: IconProps) {
  return <Svg {...props}><path d="M21.58 7.5A5.081 5.081 0 0 1 16.5 12.58A5.081 5.081 0 0 1 11.42 7.5A5.081 5.081 0 0 1 16.5 2.42A5.081 5.081 0 0 1 21.58 7.5ZM12.79 11.21L2.63 21.38M5.25 18.75L7.88 21.38M8.63 15.38L11.25 18" /></Svg>;
}

export function List(props: IconProps) {
  return <Svg {...props}><path d="M2.42 5.48H21.58M2.42 12.38H21.58M2.42 19.28H21.58" /></Svg>;
}

export function LogOut(props: IconProps) {
  return <Svg {...props}><path d="M9.32 2.42H5.87A3.443 3.443 0 0 0 2.42 5.87V18.13A3.443 3.443 0 0 0 5.87 21.58H9.32M7.78 12H20.2M16.98 7.4L21.58 12L16.98 16.6" /></Svg>;
}

export function Monitor(props: IconProps) {
  return <Svg {...props}><path d="M5.25 3.17H18.75A2.831 2.831 0 0 1 21.58 6V12.75A2.831 2.831 0 0 1 18.75 15.58H5.25A2.831 2.831 0 0 1 2.42 12.75V6A2.831 2.831 0 0 1 5.25 3.17ZM12 15.75V21.58M7.88 21.58H16.13" /></Svg>;
}

export function More(props: IconProps) {
  return <Svg {...props}><path d="M6.17 12A1.669 1.669 0 0 1 4.5 13.67A1.669 1.669 0 0 1 2.83 12A1.669 1.669 0 0 1 4.5 10.33A1.669 1.669 0 0 1 6.17 12ZM13.67 12A1.669 1.669 0 0 1 12 13.67A1.669 1.669 0 0 1 10.33 12A1.669 1.669 0 0 1 12 10.33A1.669 1.669 0 0 1 13.67 12ZM21.17 12A1.669 1.669 0 0 1 19.5 13.67A1.669 1.669 0 0 1 17.83 12A1.669 1.669 0 0 1 19.5 10.33A1.669 1.669 0 0 1 21.17 12Z" fill="currentColor" stroke="none" fillRule="evenodd" /></Svg>;
}

export function Plus(props: IconProps) {
  return <Svg {...props}><path d="M5.42 12H18.58M12 5.42V18.58" /></Svg>;
}

export function Said(props: IconProps) {
  return <Svg {...props}><path d="M11.25 8.63A5.62 5.62 0 0 1 7.08 14.06A1.126 1.126 0 0 1 5.7 13.26A1.126 1.126 0 0 1 6.5 11.89L6.75 11.81A1.134 1.134 0 0 0 7.46 11.05A1.134 1.134 0 0 0 7.25 10.04A2.252 2.252 0 0 1 7.14 7.36A2.252 2.252 0 0 1 9.66 6.47A2.252 2.252 0 0 1 11.25 8.63ZM18 8.63A5.62 5.62 0 0 1 13.83 14.06A1.126 1.126 0 0 1 12.45 13.26A1.126 1.126 0 0 1 13.25 11.89L13.5 11.81A1.134 1.134 0 0 0 14.21 11.05A1.134 1.134 0 0 0 14 10.04A2.252 2.252 0 0 1 13.89 7.36A2.252 2.252 0 0 1 16.41 6.47A2.252 2.252 0 0 1 18 8.63Z" fill="currentColor" stroke="none" fillRule="evenodd" /><path d="M3.03 4.61A4.461 4.461 0 0 1 6.87 2.42H17.13A4.451 4.451 0 0 1 21.58 6.85V13.66A4.4 4.4 0 0 1 20.97 15.9A4.461 4.461 0 0 1 17.13 18.09H8.29L7.91 18.14L7.56 18.3L3.99 20.52A1.035 1.035 0 0 1 2.95 20.55A1.035 1.035 0 0 1 2.42 19.65V6.85A4.4 4.4 0 0 1 3.03 4.61Z" /></Svg>;
}

export function Search(props: IconProps) {
  return <Svg {...props}><path d="M17.83 10.13A7.706 7.706 0 0 1 10.13 17.83A7.706 7.706 0 0 1 2.42 10.13A7.706 7.706 0 0 1 10.12 2.42A7.706 7.706 0 0 1 17.83 10.13ZM15.7 15.7L21.38 21.38" /></Svg>;
}

export function Send(props: IconProps) {
  return <Svg {...props}><path d="M12 18.58V6.81M6.97 10.45L12 5.42L17.03 10.45" /></Svg>;
}

export function Server(props: IconProps) {
  return <Svg {...props}><path d="M8.63 7.69A1.5 1.5 0 0 1 7.13 9.19A1.5 1.5 0 0 1 5.63 7.69A1.5 1.5 0 0 1 7.12 6.19A1.5 1.5 0 0 1 8.63 7.69ZM8.63 16.31A1.5 1.5 0 0 1 7.13 17.81A1.5 1.5 0 0 1 5.63 16.31A1.5 1.5 0 0 1 7.13 14.81A1.5 1.5 0 0 1 8.63 16.31Z" fill="currentColor" stroke="none" fillRule="evenodd" /><path d="M5.63 3.17H18.38A3.206 3.206 0 0 1 21.58 6.38V17.63A3.206 3.206 0 0 1 18.38 20.83H5.63A3.206 3.206 0 0 1 2.42 17.63V6.38A3.206 3.206 0 0 1 5.63 3.17ZM3 12H21" /></Svg>;
}

export function Signal(props: IconProps) {
  return <Svg {...props}><path d="M14.04 12A2.044 2.044 0 0 1 12 14.04A2.044 2.044 0 0 1 9.96 12A2.044 2.044 0 0 1 12 9.96A2.044 2.044 0 0 1 14.04 12Z" fill="currentColor" stroke="none" /><path d="M15.71 8.29A5.244 5.244 0 0 1 15.71 15.71M18.63 5.37A9.329 9.329 0 0 1 21.37 12A9.368 9.368 0 0 1 18.63 18.63M8.29 15.71A5.244 5.244 0 0 1 8.29 8.29M5.37 18.63A9.329 9.329 0 0 1 2.63 12A9.368 9.368 0 0 1 5.37 5.37" /></Svg>;
}

export function Ticket(props: IconProps) {
  return <Svg {...props}><path d="M16.5 9.75A1.125 1.125 0 0 1 15.38 10.88A1.125 1.125 0 0 1 14.25 9.75A1.125 1.125 0 0 1 15.38 8.63A1.125 1.125 0 0 1 16.5 9.75ZM16.5 14.25A1.125 1.125 0 0 1 15.38 15.38A1.125 1.125 0 0 1 14.25 14.25A1.125 1.125 0 0 1 15.38 13.13A1.125 1.125 0 0 1 16.5 14.25Z" fill="currentColor" stroke="none" fillRule="evenodd" /><path d="M3.02 6A2.072 2.072 0 0 1 4.47 5.42H19.53A2.106 2.106 0 0 1 20.98 6A1.958 1.958 0 0 1 21.58 7.39V9.72L21.54 9.87L21.44 9.99L21.29 10.05A2.096 2.096 0 0 0 20.03 10.71A1.917 1.917 0 0 0 20.03 13.29A2.052 2.052 0 0 0 21.29 13.95L21.44 14.01L21.54 14.13L21.58 14.28V16.61A1.908 1.908 0 0 1 20.98 18A2.072 2.072 0 0 1 19.53 18.58H4.47A2.106 2.106 0 0 1 3.02 18A1.958 1.958 0 0 1 2.42 16.61V14.28L2.46 14.13L2.56 14.01L2.71 13.95A2.096 2.096 0 0 0 3.97 13.29A1.917 1.917 0 0 0 3.97 10.71A2.052 2.052 0 0 0 2.71 10.05L2.56 9.99L2.46 9.87L2.42 9.72V7.39A1.908 1.908 0 0 1 3.02 6Z" /></Svg>;
}

export function Trash(props: IconProps) {
  return <Svg {...props}><path d="M10.51 1.71H13.49A1.673 1.673 0 0 1 15.17 3.39V5.42H8.83V3.39A1.673 1.673 0 0 1 10.51 1.71Z" fill="currentColor" stroke="none" /><path d="M5.11 6.29L6.21 18.66A3.206 3.206 0 0 0 9.4 21.58H14.6A3.206 3.206 0 0 0 17.79 18.66L18.89 6.29M2.42 5.63H21.58" /></Svg>;
}

export function UserPlus(props: IconProps) {
  return <Svg {...props}><path d="M11.79 6.38A3.169 3.169 0 0 1 8.63 9.54A3.169 3.169 0 0 1 5.46 6.38A3.169 3.169 0 0 1 8.63 3.21A3.169 3.169 0 0 1 11.79 6.38Z" fill="currentColor" stroke="none" /><path d="M2.63 20.63V19.13A6.001 6.001 0 0 1 8.63 13.12A6.001 6.001 0 0 1 14.63 19.13V20.63M15.38 6.38H21.38M18.38 3.38V9.38" /></Svg>;
}

export function Users(props: IconProps) {
  return <Svg {...props}><path d="M11.79 6A3.169 3.169 0 0 1 8.63 9.17A3.169 3.169 0 0 1 5.46 6A3.169 3.169 0 0 1 8.63 2.83A3.169 3.169 0 0 1 11.79 6ZM19.67 6.38A2.419 2.419 0 0 1 17.25 8.79A2.419 2.419 0 0 1 14.83 6.37A2.419 2.419 0 0 1 17.25 3.96A2.419 2.419 0 0 1 19.67 6.38Z" fill="currentColor" stroke="none" fillRule="evenodd" /><path d="M2.63 20.25V18.75A6.001 6.001 0 0 1 8.63 12.75A6.001 6.001 0 0 1 14.63 18.75V20.25M17.49 12.65A5.625 5.625 0 0 1 21.38 18V20.25" /></Svg>;
}

export function Minus(props: IconProps) {
  return <Svg {...props}><path d="M5.42 12H18.58" /></Svg>;
}
