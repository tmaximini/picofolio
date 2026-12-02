import type { HTMLAttributes, ReactNode } from "react";

type CardProps = HTMLAttributes<HTMLDivElement> & {
  interactive?: boolean;
  flush?: boolean;
  children?: ReactNode;
};

export function Card({ interactive, flush, className, children, onClick, onKeyDown, ...rest }: CardProps) {
  const classes = [
    "card",
    interactive && "card--interactive",
    flush && "card--flush",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  const isBtn = Boolean(interactive && onClick);
  return (
    <div
      className={classes}
      role={isBtn ? "button" : rest.role}
      tabIndex={isBtn ? 0 : rest.tabIndex}
      onClick={onClick}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (!e.defaultPrevented && isBtn && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onClick?.(e as unknown as React.MouseEvent<HTMLDivElement>);
        }
      }}
      {...rest}
    >
      {children}
    </div>
  );
}
