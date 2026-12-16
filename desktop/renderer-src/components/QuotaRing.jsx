import React from "react";

export function QuotaRing({ model, size = 120 }) {
  const isLayered = model?.mode === "layered" && Array.isArray(model?.layers) && model.layers.length > 0;
  const isAccentDashed = model?.dashedTone === "accent-muted";
  const singleLayer = !isLayered || model.layers.length <= 2;

  return (
    <div
      className="relative shrink-0 select-none"
      style={{ width: `${size}px`, height: `${size}px` }}
      aria-label={`${model?.displayName || "Agent"} ${model?.centerPrimary || ""}`.trim()}
    >
      <svg
        viewBox="0 0 120 120"
        width={size}
        height={size}
        className="block overflow-visible"
        aria-hidden="true"
      >
        <circle
          cx="60"
          cy="60"
          r="56.5"
          fill="none"
          stroke="var(--border)"
          strokeWidth="1"
          strokeDasharray="1 5"
          opacity="0.7"
        />
        {[0, 90, 180, 270].map((deg) => (
          <line
            key={deg}
            x1="60"
            y1="1.5"
            x2="60"
            y2="4.5"
            stroke="var(--border-strong)"
            strokeWidth="1.25"
            opacity="0.55"
            transform={`rotate(${deg} 60 60)`}
          />
        ))}

        {isLayered ? (
          model.layers.map((layer) => (
            <g key={layer.id} transform="rotate(-90 60 60)">
              <circle
                cx="60"
                cy="60"
                r={layer.r}
                fill="none"
                stroke="var(--border)"
                strokeWidth={layer.strokeWidth}
                opacity="0.75"
              />
              <circle
                cx="60"
                cy="60"
                r={layer.r}
                fill="none"
                stroke={layer.colorVar}
                strokeWidth={layer.strokeWidth}
                strokeLinecap="butt"
                strokeDasharray={layer.circumference}
                strokeDashoffset={layer.dashOffset}
                className="transition-[stroke-dashoffset] duration-500 ease-out"
              />
            </g>
          ))
        ) : (
          <g transform="rotate(-90 60 60)">
            <circle
              cx="60"
              cy="60"
              r="45"
              fill="none"
              stroke="var(--border)"
              strokeWidth="4.5"
              opacity="0.45"
            />
            <circle
              cx="60"
              cy="60"
              r="45"
              fill="none"
              stroke={isAccentDashed ? "var(--hg-accent)" : "var(--border-strong)"}
              strokeWidth="4.5"
              strokeDasharray="5 4"
              strokeLinecap="butt"
              opacity={isAccentDashed ? 0.6 : 0.75}
            />
          </g>
        )}
      </svg>

      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-2 text-center">
        <span
          className={
            isLayered
              ? `${
                  singleLayer ? "text-[20px]" : "text-[16px]"
                } font-mono font-bold leading-none tracking-tight text-foreground tabular-nums`
              : "text-[13px] font-medium leading-tight text-muted-foreground"
          }
        >
          {model?.centerPrimary || "—"}
        </span>
        {model?.centerSecondary ? (
          <span
            className={
              isLayered
                ? "mt-1 max-w-[64px] truncate font-mono text-[13px] leading-none text-muted-foreground tabular-nums"
                : "mt-0.5 max-w-[78px] truncate font-mono text-[13px] leading-none text-foreground/80 tabular-nums"
            }
          >
            {model.centerSecondary}
          </span>
        ) : null}
      </div>
    </div>
  );
}
