import { useState, type ReactNode } from 'react';
import { Sun } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Slider } from '@/components/ui/slider';
import { Button } from '@/components/ui/button';
import { getSavedPolishLevel, savePolishLevel } from '@/lib/polish-image';

interface PolishLevelPopoverProps {
  /** The button that opens the popover */
  children: ReactNode;
  /** e.g. "Polish 12 photos" */
  applyLabel: string;
  onApply: (level: number) => void;
  disabled?: boolean;
}

/** Brightness slider + Apply, for polishing several photos at once. */
export function PolishLevelPopover({ children, applyLabel, onApply, disabled }: PolishLevelPopoverProps) {
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState(getSavedPolishLevel);

  return (
    <Popover open={open} onOpenChange={o => { if (o) setLevel(getSavedPolishLevel()); setOpen(o); }}>
      <PopoverTrigger asChild disabled={disabled}>
        {children}
      </PopoverTrigger>
      <PopoverContent className="w-72" align="start">
        <div className="space-y-3">
          <div>
            <p className="text-sm font-medium">Brightness</p>
            <p className="text-xs text-muted-foreground">
              Brightens dark photos until the background is near white. Higher = brighter. No AI; texture is kept.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <Slider
              value={[level]}
              onValueChange={([v]) => setLevel(v)}
              min={0}
              max={100}
              step={5}
              className="flex-1"
            />
            <span className="w-8 text-right text-sm tabular-nums">{level}</span>
          </div>
          <div className="flex justify-between text-[10px] text-muted-foreground -mt-1">
            <span>Light touch</span>
            <span>Very bright</span>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Tip: open one photo and press Polish to see this level live before doing many.
          </p>
          <Button
            className="w-full"
            size="sm"
            onClick={() => {
              savePolishLevel(level);
              setOpen(false);
              onApply(level);
            }}
          >
            <Sun className="w-4 h-4 mr-1" />
            {applyLabel}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
