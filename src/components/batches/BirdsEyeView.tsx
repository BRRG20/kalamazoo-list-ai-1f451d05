import { useState, useMemo, useCallback, memo, useRef, useEffect } from 'react';
import { StorageImg } from '@/components/StorageImg';
import { FixedSizeGrid as Grid } from 'react-window';
import { X, ZoomIn, Check, Undo2, Trash2, Loader2, Search, Filter, AlertTriangle, Plus, CheckSquare, Combine, ArrowUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogHeader, DialogFooter } from '@/components/ui/dialog';
import { VisuallyHidden } from '@/components/ui/visually-hidden';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { toast } from 'sonner';
import type { Product, ProductImage } from '@/types';
import { cn } from '@/lib/utils';

interface MoveHistory {
  imageIds: string[];
  fromProductId: string;
  toProductId: string;
}

type FilterMode = 'all' | 'with-images' | 'empty';

interface BirdsEyeViewProps {
  products: Product[];
  productImages: Record<string, ProductImage[]>;
  onClose: () => void;
  onMoveImages: (imageIds: string[], fromProductId: string, toProductId: string) => void;
  onDeleteImage?: (imageId: string) => Promise<void>;
  onDeleteEmptyProducts?: (productIds: string[]) => Promise<void>;
  onCreateNewProduct?: (imageIds: string[]) => void | Promise<void>;
  onMergeProducts?: (productIds: string[]) => void;
  isLoading?: boolean;
  // Product selection props
  selectedProductIds?: Set<string>;
  onToggleProductSelection?: (productId: string) => void;
  onBulkSelectProducts?: (productIds: string[]) => void;
  onDeselectAllProducts?: () => void;
}

// Memoized image tile with local hover state to prevent frozen hover in virtualized grid
const ImageTile = memo(function ImageTile({
  image,
  imgIndex,
  productId,
  isSelected,
  justMoved,
  isDeleting,
  onDragStart,
  onDragEnd,
  onToggleImageSelection,
  onPreview,
  onDeleteImage,
  onDeleteSingle,
}: {
  image: ProductImage;
  imgIndex: number;
  productId: string;
  isSelected: boolean;
  justMoved: boolean;
  isDeleting: boolean;
  onDragStart: (e: React.DragEvent, imageId: string, productId: string, imageUrl: string) => void;
  onDragEnd: () => void;
  onToggleImageSelection: (imageId: string, productId: string) => void;
  onPreview: (url: string) => void;
  onDeleteImage?: (imageId: string) => Promise<void>;
  onDeleteSingle: (e: React.MouseEvent, imageId: string) => void;
}) {
  const [isHovered, setIsHovered] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  return (
    <div
      draggable={!isDeleting}
      onDragStart={(e) => onDragStart(e, image.id, productId, image.url)}
      onDragEnd={onDragEnd}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className={cn(
        "relative aspect-square rounded overflow-hidden cursor-grab active:cursor-grabbing transition-all duration-300",
        isSelected && "ring-2 ring-primary",
        justMoved && "ring-2 ring-green-500 scale-105 shadow-lg",
        isDeleting && "opacity-50",
        loadFailed && "bg-amber-50 dark:bg-amber-950/40 border border-amber-300"
      )}
      onClick={(e) => {
        e.stopPropagation();
        if (!isDeleting) {
          onToggleImageSelection(image.id, productId);
        }
      }}
    >
      {loadFailed ? (
        // Visible fallback + retry so users notice broken thumbnails instead
        // of seeing the default broken-image icon silently.
        <div className="w-full h-full flex flex-col items-center justify-center text-[10px] text-amber-700 dark:text-amber-300 gap-1 p-1 text-center">
          <AlertTriangle className="w-4 h-4" />
          <span>Image failed</span>
          <button
            className="underline"
            onClick={(e) => {
              e.stopPropagation();
              setLoadFailed(false);
            }}
          >
            Retry
          </button>
        </div>
      ) : (
        <StorageImg
          src={image.thumb_url || image.url}
          alt={`Image ${imgIndex + 1}`}
          loading="lazy"
          onError={() => setLoadFailed(true)}
          className={cn(
            "w-full h-full object-cover transition-all duration-300 pointer-events-none",
            justMoved && "brightness-110"
          )}
        />
      )}
      
      {/* Selection overlay */}
      <div className={cn(
        "absolute inset-0 transition-opacity flex items-center justify-center",
        isSelected ? "bg-primary/30" : justMoved ? "bg-green-500/30" : isHovered ? "bg-black/30" : "bg-black/0"
      )}>
        {isSelected && (
          <Check className="w-4 h-4 text-white drop-shadow-md" />
        )}
        {justMoved && !isSelected && (
          <Check className="w-4 h-4 text-green-100 drop-shadow-md animate-bounce" />
        )}
        {isDeleting && (
          <Loader2 className="w-4 h-4 text-white animate-spin" />
        )}
      </div>

      {/* Expand button - use local hover state */}
      <button
        className={cn(
          "absolute top-0.5 left-0.5 p-0.5 rounded bg-black/50 transition-opacity",
          isHovered ? "opacity-100" : "opacity-0"
        )}
        onClick={(e) => {
          e.stopPropagation();
          onPreview(image.url);
        }}
      >
        <ZoomIn className="w-3 h-3 text-white" />
      </button>

      {/* Delete button - use local hover state */}
      {onDeleteImage && (
        <button
          className={cn(
            "absolute top-0.5 right-0.5 p-0.5 rounded bg-destructive/80 hover:bg-destructive transition-opacity",
            isHovered ? "opacity-100" : "opacity-0"
          )}
          onClick={(e) => onDeleteSingle(e, image.id)}
          disabled={isDeleting}
        >
          <Trash2 className="w-3 h-3 text-white" />
        </button>
      )}
    </div>
  );
});

// Props for the memoized product card. Handlers receive the productId so the
// parent can keep a single stable callback per handler type (no per-cell inline
// arrows), which is critical to prevent the whole virtualized grid from
// re-rendering on every hover/selection change.
interface ProductCardProps {
  product: Product;
  productIndex: number;
  images: ProductImage[];
  isProductSelected: boolean;
  hasSelectedImages: boolean;
  isDropTarget: boolean;
  canReceive: boolean;
  justReceived: boolean;
  selectedImages: Map<string, { imageId: string; productId: string }>;
  recentlyMovedImages: Set<string>;
  deletingImages: Set<string>;
  onToggleProductSelection?: (productId: string) => void;
  onDragOver: (e: React.DragEvent, productId: string) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent, productId: string) => void;
  onCardClick: (productId: string, canReceive: boolean) => void;
  onToggleImageSelection: (imageId: string, productId: string) => void;
  onDragStart: (e: React.DragEvent, imageId: string, productId: string, imageUrl: string) => void;
  onDragEnd: () => void;
  onPreview: (url: string) => void;
  onDeleteImage?: (imageId: string) => Promise<void>;
  onDeleteSingle: (e: React.MouseEvent, imageId: string) => void;
}

// Custom compare: a ProductCard only needs to re-render when something about
// THIS card changed. Selection/move/delete Sets change reference on every
// toggle, but we only care if an image in *this* product was affected.
function areProductCardPropsEqual(prev: ProductCardProps, next: ProductCardProps): boolean {
  if (prev.product !== next.product) return false;
  if (prev.images !== next.images) return false;
  if (prev.productIndex !== next.productIndex) return false;
  if (prev.isProductSelected !== next.isProductSelected) return false;
  if (prev.hasSelectedImages !== next.hasSelectedImages) return false;
  if (prev.isDropTarget !== next.isDropTarget) return false;
  if (prev.canReceive !== next.canReceive) return false;
  if (prev.justReceived !== next.justReceived) return false;

  // Check per-image state only for images belonging to this card
  const imgs = next.images ?? [];
  for (const img of imgs) {
    if (!img || !img.id) continue;
    if (prev.selectedImages.has(img.id) !== next.selectedImages.has(img.id)) return false;
    if (prev.recentlyMovedImages.has(img.id) !== next.recentlyMovedImages.has(img.id)) return false;
    if (prev.deletingImages.has(img.id) !== next.deletingImages.has(img.id)) return false;
  }

  // Handlers are expected to be stable (wrapped in useCallback upstream); if
  // they change it's a real functional change and we should re-render.
  if (prev.onToggleProductSelection !== next.onToggleProductSelection) return false;
  if (prev.onDragOver !== next.onDragOver) return false;
  if (prev.onDragLeave !== next.onDragLeave) return false;
  if (prev.onDrop !== next.onDrop) return false;
  if (prev.onCardClick !== next.onCardClick) return false;
  if (prev.onToggleImageSelection !== next.onToggleImageSelection) return false;
  if (prev.onDragStart !== next.onDragStart) return false;
  if (prev.onDragEnd !== next.onDragEnd) return false;
  if (prev.onPreview !== next.onPreview) return false;
  if (prev.onDeleteImage !== next.onDeleteImage) return false;
  if (prev.onDeleteSingle !== next.onDeleteSingle) return false;

  return true;
}

const ProductCard = memo(function ProductCard({
  product,
  productIndex,
  images,
  isProductSelected,
  hasSelectedImages,
  isDropTarget,
  canReceive,
  justReceived,
  selectedImages,
  recentlyMovedImages,
  deletingImages,
  onToggleProductSelection,
  onDragOver,
  onDragLeave,
  onDrop,
  onCardClick,
  onToggleImageSelection,
  onDragStart,
  onDragEnd,
  onPreview,
  onDeleteImage,
  onDeleteSingle,
}: ProductCardProps) {
  // Guard against undefined product
  if (!product || !product.id) {
    return null;
  }
  
  // Guard images to always be an array
  const safeImages = images ?? [];
  
  return (
    <div
      className={cn(
        "border-2 rounded-lg p-2 bg-card transition-all duration-200 relative h-full",
        isDropTarget && "border-primary ring-2 ring-primary/30 bg-primary/10 scale-[1.02] shadow-lg",
        !isDropTarget && canReceive && "border-dashed border-muted-foreground/50 hover:border-primary/50 cursor-pointer",
        !isDropTarget && !canReceive && "border-border",
        hasSelectedImages && "ring-2 ring-primary border-primary",
        justReceived && "ring-2 ring-green-500 bg-green-500/10 border-green-500",
        // IMPROVED: Bold green selection for product cards
        isProductSelected && "ring-4 ring-green-500 border-green-500 bg-green-500/10 shadow-lg"
      )}
      onDragOver={(e) => onDragOver(e, product.id)}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, product.id)}
      onClick={() => onCardClick(product.id, canReceive && !hasSelectedImages)}
    >
      {/* Selection overlay for selected products */}
      {isProductSelected && (
        <div className="absolute inset-0 z-10 bg-green-500/10 pointer-events-none rounded-lg flex items-center justify-center">
          <div className="absolute top-2 right-2 w-6 h-6 rounded-full bg-green-500 flex items-center justify-center shadow-lg">
            <Check className="w-4 h-4 text-white" />
          </div>
        </div>
      )}
      
      {/* Drop indicator overlay */}
      {isDropTarget && (
        <div className="absolute inset-0 z-20 bg-primary/20 flex items-center justify-center pointer-events-none rounded-lg">
          <div className="bg-primary text-primary-foreground px-3 py-1.5 rounded-md shadow-lg font-medium text-xs flex items-center gap-1.5">
            <Plus className="w-3 h-3" />
            Drop here
          </div>
        </div>
      )}
      
      {/* Product header with checkbox */}
      <div className="flex items-center justify-between mb-2 relative z-20">
        <div className="flex items-center gap-1.5">
          {onToggleProductSelection && (
            <Checkbox
              checked={isProductSelected}
              onCheckedChange={() => onToggleProductSelection(product.id)}
              onClick={(e) => e.stopPropagation()}
              className={cn(
                "h-5 w-5 transition-colors",
                isProductSelected && "border-green-500 bg-green-500 text-white"
              )}
            />
          )}
          <span className="text-xs font-medium text-muted-foreground truncate">
            #{product.batch_number ?? productIndex + 1}
          </span>
        </div>
        <span className={cn(
          "text-xs px-1.5 py-0.5 rounded",
          safeImages.length === 0
            ? "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400"
            : "bg-muted text-muted-foreground"
        )}>
          {safeImages.length} img
        </span>
      </div>

      {/* Product title with tooltip */}
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="block text-xs font-medium truncate mb-2 cursor-help relative z-20">
            {product.title || product.sku || 'Untitled'}
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-xs">
          <p>{product.title || product.sku || 'Untitled'}</p>
          {product.brand && <p className="text-xs text-muted-foreground">Brand: {product.brand}</p>}
          {product.garment_type && <p className="text-xs text-muted-foreground">Type: {product.garment_type}</p>}
        </TooltipContent>
      </Tooltip>

      {/* Images grid */}
      <div className="grid grid-cols-3 gap-1 relative z-20">
        {safeImages.map((image, imgIndex) => {
          // Guard against undefined image
          if (!image || !image.id) return null;
          const isSelected = selectedImages.has(image.id);
          const justMoved = recentlyMovedImages.has(image.id);
          const isDeleting = deletingImages.has(image.id);
          
          return (
            <ImageTile
              key={image.id}
              image={image}
              imgIndex={imgIndex}
              productId={product.id}
              isSelected={isSelected}
              justMoved={justMoved}
              isDeleting={isDeleting}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
              onToggleImageSelection={onToggleImageSelection}
              onPreview={onPreview}
              onDeleteImage={onDeleteImage}
              onDeleteSingle={onDeleteSingle}
            />
          );
        })}

        {/* Empty state */}
        {safeImages.length === 0 && (
          <div className="col-span-3 aspect-video flex flex-col items-center justify-center bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 rounded">
            <AlertTriangle className="w-4 h-4 text-amber-500 mb-1" />
            <span className="text-xs text-amber-700 dark:text-amber-400 font-medium">Empty group</span>
            <span className="text-xs text-amber-600 dark:text-amber-500">0 images</span>
          </div>
        )}
      </div>
    </div>
  );
}, areProductCardPropsEqual);

export function BirdsEyeView({
  products = [],
  productImages = {},
  onClose,
  onMoveImages,
  onDeleteImage,
  onDeleteEmptyProducts,
  onCreateNewProduct,
  onMergeProducts,
  isLoading = false,
  selectedProductIds = new Set<string>(),
  onToggleProductSelection,
  onBulkSelectProducts,
  onDeselectAllProducts,
}: BirdsEyeViewProps) {
  // Ensure products and productImages are never undefined - use stable empty defaults
  const safeProducts = useMemo(() => {
    if (!Array.isArray(products)) return [];
    return products.filter(p => p && typeof p.id === 'string');
  }, [products]);
  
  const safeProductImages = useMemo(() => {
    if (!productImages || typeof productImages !== 'object') return {};
    return productImages;
  }, [productImages]);
  
  // Ensure selectedProductIds is always a valid Set
  const safeSelectedProductIds = useMemo(() => {
    if (selectedProductIds instanceof Set) return selectedProductIds;
    return new Set<string>();
  }, [selectedProductIds]);
  
  const [selectedImages, setSelectedImages] = useState<Map<string, { imageId: string; productId: string }>>(new Map());
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [dropTargetProductId, setDropTargetProductId] = useState<string | null>(null);
  const [recentlyMovedImages, setRecentlyMovedImages] = useState<Set<string>>(new Set());
  const [recentlyReceivedProduct, setRecentlyReceivedProduct] = useState<string | null>(null);
  const [lastMove, setLastMove] = useState<MoveHistory | null>(null);
  const [draggedImageData, setDraggedImageData] = useState<{ imageId: string; productId: string } | null>(null);
  const [deletingImages, setDeletingImages] = useState<Set<string>>(new Set());

  // Refs mirror the hot-path state so drag/drop/click handlers can read the
  // latest values without listing those states in useCallback deps. Handler
  // identity then stays stable across selection changes, which is what lets
  // the memoized ProductCard avoid re-rendering on every click.
  const selectedImagesRef = useRef(selectedImages);
  const draggedImageDataRef = useRef(draggedImageData);
  const safeProductsRef = useRef(safeProducts);
  const onMoveImagesRef = useRef(onMoveImages);
  useEffect(() => { selectedImagesRef.current = selectedImages; }, [selectedImages]);
  useEffect(() => { draggedImageDataRef.current = draggedImageData; }, [draggedImageData]);
  useEffect(() => { safeProductsRef.current = safeProducts; }, [safeProducts]);
  useEffect(() => { onMoveImagesRef.current = onMoveImages; }, [onMoveImages]);

  // Escape closes Birds Eye (unless typing in a field or a dialog is open on top)
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return;
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Tracks whether the user has made a product-selection action *inside*
  // Bird's Eye View. Selection carried over from the home-page grid should
  // NOT imply "merge intent", so the Merge button is gated on this flag.
  const [hasInternalProductSelection, setHasInternalProductSelection] = useState(false);

  // When selection drops to zero (e.g. via parent-side clear), forget the
  // in-view intent flag so the next selection batch starts clean.
  useEffect(() => {
    if (safeSelectedProductIds.size === 0 && hasInternalProductSelection) {
      setHasInternalProductSelection(false);
    }
  }, [safeSelectedProductIds, hasInternalProductSelection]);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [showCleanupDialog, setShowCleanupDialog] = useState(false);
  const [isDeletingEmpty, setIsDeletingEmpty] = useState(false);
  const [isCreateNewDropTarget, setIsCreateNewDropTarget] = useState(false);
  const [isMergingProducts, setIsMergingProducts] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [showScrollTop, setShowScrollTop] = useState(false);
  
  // Pagination state for "Load more" chunking
  const ITEMS_PER_PAGE = 30;
  const [displayLimit, setDisplayLimit] = useState(ITEMS_PER_PAGE);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  
  const containerRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<Grid>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const resizeTimeoutRef = useRef<number | null>(null);
  const containerSizeRef = useRef({ width: 0, height: 0 }); // Stable ref for size

  // Measure container for virtualized grid - debounced and stable
  useEffect(() => {
    const updateSize = () => {
      // Skip size updates during mutations to prevent flickering
      if (isMutating) return;
      
      if (containerRef.current) {
        const width = containerRef.current.clientWidth;
        const height = containerRef.current.clientHeight;
        // Only update if values are valid and changed significantly (> 10px)
        if (width > 0 && height > 0) {
          const widthDiff = Math.abs(containerSizeRef.current.width - width);
          const heightDiff = Math.abs(containerSizeRef.current.height - height);
          if (widthDiff > 10 || heightDiff > 10 || containerSizeRef.current.width === 0) {
            containerSizeRef.current = { width, height };
            setContainerSize({ width, height });
          }
        }
      }
    };
    
    const debouncedUpdateSize = () => {
      if (resizeTimeoutRef.current) {
        window.clearTimeout(resizeTimeoutRef.current);
      }
      resizeTimeoutRef.current = window.setTimeout(updateSize, 150);
    };
    
    // Initial measurement only if not set
    if (containerSizeRef.current.width === 0) {
      // Delay initial measurement to allow DOM to settle
      setTimeout(updateSize, 50);
    }
    
    window.addEventListener('resize', debouncedUpdateSize);
    
    return () => {
      window.removeEventListener('resize', debouncedUpdateSize);
      if (resizeTimeoutRef.current) {
        window.clearTimeout(resizeTimeoutRef.current);
      }
    };
  }, [isMutating]);

  // Count empty and populated products
  const productStats = useMemo(() => {
    let withImages = 0;
    let empty = 0;
    let totalImageCount = 0;
    
    safeProducts.forEach(p => {
      if (!p || !p.id) return;
      const images = safeProductImages[p.id];
      const count = Array.isArray(images) ? images.length : 0;
      totalImageCount += count;
      if (count > 0) {
        withImages++;
      } else {
        empty++;
      }
    });
    
    return { withImages, empty, totalImageCount };
  }, [safeProducts, safeProductImages]);

  // Get empty product IDs for cleanup
  const emptyProductIds = useMemo(() => {
    return safeProducts
      .filter(p => p && p.id && (safeProductImages[p.id]?.length || 0) === 0)
      .map(p => p.id);
  }, [safeProducts, safeProductImages]);

  // Filter products based on search query AND filter mode
  const allFilteredProducts = useMemo(() => {
    try {
      let result = safeProducts.filter(p => p && p.id);
      
      // Apply filter mode
      if (filterMode === 'with-images') {
        result = result.filter(p => {
          const images = safeProductImages[p.id];
          return Array.isArray(images) && images.length > 0;
        });
      } else if (filterMode === 'empty') {
        result = result.filter(p => {
          const images = safeProductImages[p.id];
          return !Array.isArray(images) || images.length === 0;
        });
      }
      
      // Apply search
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase();
        result = result.filter(product => {
          if (!product) return false;
          return (
            product.title?.toLowerCase().includes(query) ||
            product.sku?.toLowerCase().includes(query) ||
            product.brand?.toLowerCase().includes(query) ||
            product.garment_type?.toLowerCase().includes(query)
          );
        });
      }
      
      return result;
    } catch (error) {
      console.error('Error filtering products:', error);
      return [];
    }
  }, [safeProducts, safeProductImages, searchQuery, filterMode]);

  // Reset pagination when filters/search change
  useEffect(() => {
    setDisplayLimit(ITEMS_PER_PAGE);
  }, [searchQuery, filterMode]);

  // Paginated products for display (chunk loading)
  const filteredProducts = useMemo(() => {
    return allFilteredProducts.slice(0, displayLimit);
  }, [allFilteredProducts, displayLimit]);

  // Check if there are more products to load
  const hasMoreProducts = allFilteredProducts.length > displayLimit;
  const remainingCount = allFilteredProducts.length - displayLimit;

  // Handle load more
  const handleLoadMore = useCallback(() => {
    setIsLoadingMore(true);
    // Small delay to show loading state
    setTimeout(() => {
      setDisplayLimit(prev => prev + ITEMS_PER_PAGE);
      setIsLoadingMore(false);
    }, 100);
  }, []);

  // Count total images (for filtered products)
  const totalImages = useMemo(() => {
    try {
      return filteredProducts.reduce((sum, p) => {
        if (!p || !p.id) return sum;
        const images = safeProductImages[p.id];
        return sum + (Array.isArray(images) ? images.length : 0);
      }, 0);
    } catch (error) {
      console.error('Error counting images:', error);
      return 0;
    }
  }, [filteredProducts, safeProductImages]);

  // Calculate grid dimensions for virtualization
  // Calculate grid dimensions for virtualization (with safety bounds)
  const gridConfig = useMemo(() => {
    const gap = 16;
    const padding = 16;
    const availableWidth = Math.max(0, (containerSize.width || 0) - padding * 2);
    
    // Responsive column count (minimum 1)
    let columnCount = 2;
    if (availableWidth >= 1536) columnCount = 8;
    else if (availableWidth >= 1280) columnCount = 6;
    else if (availableWidth >= 1024) columnCount = 5;
    else if (availableWidth >= 768) columnCount = 4;
    else if (availableWidth >= 640) columnCount = 3;
    
    // Ensure columnCount is always at least 1
    columnCount = Math.max(1, columnCount);
    
    const columnWidth = Math.max(50, (availableWidth - (columnCount - 1) * gap) / columnCount);
    const rowHeight = Math.max(50, columnWidth * 1.2); // Aspect ratio for cards
    
    // Add extra row for "Create new product" drop zone when images are selected
    const showCreateDropZone = (selectedImages.size > 0 || draggedImageData) && onCreateNewProduct;
    const productCount = Array.isArray(filteredProducts) ? filteredProducts.length : 0;
    const totalItems = productCount + (showCreateDropZone ? 1 : 0);
    const rowCount = Math.max(0, Math.ceil(totalItems / columnCount));
    
    return { columnCount, columnWidth, rowHeight, rowCount, gap, padding, showCreateDropZone };
  }, [containerSize.width, filteredProducts, selectedImages.size, draggedImageData, onCreateNewProduct]);

  // Handle cleanup of empty products
  const handleCleanupEmptyProducts = useCallback(async () => {
    if (!onDeleteEmptyProducts || emptyProductIds.length === 0) return;
    
    setIsDeletingEmpty(true);
    try {
      await onDeleteEmptyProducts(emptyProductIds);
      toast.success(`Deleted ${emptyProductIds.length} empty product(s)`);
      setShowCleanupDialog(false);
    } catch (error) {
      toast.error('Failed to delete empty products');
    } finally {
      setIsDeletingEmpty(false);
    }
  }, [onDeleteEmptyProducts, emptyProductIds]);

  // Stable handler for creating new product from images
  const handleCreateProductFromImages = useCallback(async (imageIds: string[]) => {
    if (isMutating || !onCreateNewProduct || imageIds.length === 0) return;
    
    const count = imageIds.length;
    setSelectedImages(new Map());
    setIsMutating(true);
    
    try {
      await onCreateNewProduct(imageIds);
      toast.success(`Created new product with ${count} image${count > 1 ? 's' : ''}`);
    } catch (error) {
      console.error('Failed to create product:', error);
      toast.error('Failed to create product');
    } finally {
      setIsMutating(false);
    }
  }, [isMutating, onCreateNewProduct]);

  // Handle merging selected products (with mutation guard)
  const handleMergeProducts = useCallback(async () => {
    if (isMutating) return; // Prevent double operations
    
    if (safeSelectedProductIds.size < 2) {
      toast.error('Select at least 2 products to merge');
      return;
    }
    
    if (!onCreateNewProduct) {
      toast.error('Merge functionality not available');
      return;
    }
    
    setIsMutating(true);
    setIsMergingProducts(true);
    
    try {
      // Collect all image IDs from selected products
      const allImageIds: string[] = [];
      safeSelectedProductIds.forEach(productId => {
        const images = safeProductImages[productId];
        if (Array.isArray(images)) {
          images.forEach(img => {
            if (img && img.id) {
              allImageIds.push(img.id);
            }
          });
        }
      });
      
      if (allImageIds.length === 0) {
        toast.error('Selected products have no images');
        return;
      }
      
      // Use the merge handler if available, otherwise create new product with all images
      if (onMergeProducts) {
        await onMergeProducts(Array.from(safeSelectedProductIds));
      } else {
        // Create a new product with all the images
        await onCreateNewProduct(allImageIds);
      }
      
      toast.success(`Merged ${safeSelectedProductIds.size} products (${allImageIds.length} images)`);
      
      // Clear selection
      if (onDeselectAllProducts) {
        onDeselectAllProducts();
      }
    } catch (error) {
      toast.error('Failed to merge products');
    } finally {
      setIsMergingProducts(false);
      setIsMutating(false);
    }
  }, [isMutating, safeSelectedProductIds, safeProductImages, onCreateNewProduct, onMergeProducts, onDeselectAllProducts]);

  const toggleImageSelection = useCallback((imageId: string, productId: string) => {
    setSelectedImages(prev => {
      const next = new Map(prev);
      if (next.has(imageId)) {
        next.delete(imageId);
      } else {
        next.set(imageId, { imageId, productId });
      }
      return next;
    });
  }, []);

  // Wrappers around the parent's product-selection callbacks so we can detect
  // whether a selection was made *inside* Bird's Eye. Selection carried over
  // from the home-page grid should not imply merge intent — the Merge button
  // below is gated on this flag so opening Bird's Eye with pre-selected cards
  // just shows them without offering a destructive merge by default.
  const handleToggleProductSelection = useCallback((productId: string) => {
    setHasInternalProductSelection(true);
    onToggleProductSelection?.(productId);
  }, [onToggleProductSelection]);

  const handleBulkSelectProducts = useCallback((productIds: string[]) => {
    setHasInternalProductSelection(true);
    onBulkSelectProducts?.(productIds);
  }, [onBulkSelectProducts]);

  const handleDeselectAllProducts = useCallback(() => {
    setHasInternalProductSelection(false);
    onDeselectAllProducts?.();
  }, [onDeselectAllProducts]);

  // Empty-deps stable identity via refs (see selectedImagesRef comment above).
  const handleMoveToProduct = useCallback((targetProductId: string, isUndo = false) => {
    if (!targetProductId) {
      console.warn('handleMoveToProduct called with invalid targetProductId');
      return;
    }

    const sel = selectedImagesRef.current;
    const products = safeProductsRef.current;
    const moveImages = onMoveImagesRef.current;

    // Group selected images by source product
    const imagesByProduct = new Map<string, string[]>();
    const movedImageIds: string[] = [];
    let fromProductId = '';

    sel.forEach(({ imageId, productId }) => {
      if (productId && productId !== targetProductId && imageId) {
        if (!imagesByProduct.has(productId)) {
          imagesByProduct.set(productId, []);
        }
        imagesByProduct.get(productId)!.push(imageId);
        movedImageIds.push(imageId);
        fromProductId = productId;
      }
    });

    if (movedImageIds.length === 0) return;

    try {
      imagesByProduct.forEach((imageIds, sourceProductId) => {
        moveImages(imageIds, sourceProductId, targetProductId);
        fromProductId = sourceProductId;
      });
    } catch (error) {
      console.error('Error moving images:', error);
      toast.error('Failed to move images');
      return;
    }

    if (!isUndo) {
      setLastMove({
        imageIds: movedImageIds,
        fromProductId,
        toProductId: targetProductId,
      });
    } else {
      setLastMove(null);
    }

    setRecentlyMovedImages(new Set(movedImageIds));
    setRecentlyReceivedProduct(targetProductId);

    const targetProduct = products.find(p => p?.id === targetProductId);
    const targetIndex = products.findIndex(p => p?.id === targetProductId);
    const targetName = targetProduct?.title || `Product #${targetIndex >= 0 ? targetIndex + 1 : '?'}`;

    toast.success(
      isUndo
        ? `Undone: ${movedImageIds.length} image${movedImageIds.length > 1 ? 's' : ''} returned`
        : `Moved ${movedImageIds.length} image${movedImageIds.length > 1 ? 's' : ''} to ${targetName}`
    );

    setTimeout(() => {
      setRecentlyMovedImages(new Set());
      setRecentlyReceivedProduct(null);
    }, 1500);

    setSelectedImages(new Map());
    setDropTargetProductId(null);
  }, []);

  const handleUndo = useCallback(() => {
    if (!lastMove || !lastMove.imageIds || !lastMove.toProductId || !lastMove.fromProductId) {
      console.warn('handleUndo called with invalid lastMove state');
      return;
    }
    
    try {
      // Move back to original product
      onMoveImages(lastMove.imageIds, lastMove.toProductId, lastMove.fromProductId);
      
      // Show visual feedback
      setRecentlyMovedImages(new Set(lastMove.imageIds));
      setRecentlyReceivedProduct(lastMove.fromProductId);
      
      const fromProduct = safeProducts.find(p => p?.id === lastMove.fromProductId);
      const fromIndex = safeProducts.findIndex(p => p?.id === lastMove.fromProductId);
      const fromName = fromProduct?.title || `Product #${fromIndex >= 0 ? fromIndex + 1 : '?'}`;
      
      toast.success(`Undone: ${lastMove.imageIds.length} image${lastMove.imageIds.length > 1 ? 's' : ''} returned to ${fromName}`);
      
      // Clear visual feedback after animation
      setTimeout(() => {
        setRecentlyMovedImages(new Set());
        setRecentlyReceivedProduct(null);
      }, 1500);
      
      setSelectedImages(new Map());
      setLastMove(null);
    } catch (error) {
      console.error('Error during undo:', error);
      toast.error('Failed to undo move');
    }
  }, [lastMove, onMoveImages, safeProducts]);

  const handleDeleteSelected = useCallback(async () => {
    if (!onDeleteImage || selectedImages.size === 0) return;
    
    const imageIds = Array.from(selectedImages.keys());
    setDeletingImages(new Set(imageIds));
    
    try {
      for (const imageId of imageIds) {
        await onDeleteImage(imageId);
      }
      toast.success(`Deleted ${imageIds.length} image${imageIds.length > 1 ? 's' : ''}`);
      setSelectedImages(new Map());
    } catch (error) {
      toast.error('Failed to delete some images');
    } finally {
      setDeletingImages(new Set());
    }
  }, [onDeleteImage, selectedImages]);

  const handleDeleteSingle = useCallback(async (e: React.MouseEvent, imageId: string) => {
    e.stopPropagation();
    if (!onDeleteImage) return;
    
    setDeletingImages(prev => new Set(prev).add(imageId));
    
    try {
      await onDeleteImage(imageId);
      toast.success('Image deleted');
      setSelectedImages(prev => {
        const next = new Map(prev);
        next.delete(imageId);
        return next;
      });
    } catch (error) {
      toast.error('Failed to delete image');
    } finally {
      setDeletingImages(prev => {
        const next = new Set(prev);
        next.delete(imageId);
        return next;
      });
    }
  }, [onDeleteImage]);

  const clearSelection = useCallback(() => {
    setSelectedImages(new Map());
  }, []);

  // Drag and drop handlers — empty deps (read through refs) so identity stays
  // stable across selection changes. Otherwise every image click would re-create
  // them, break the ProductCard memo, and force a full grid re-render (which
  // also disrupts in-flight drag hover state).
  const handleDragStart = useCallback((e: React.DragEvent, imageId: string, productId: string, imageUrl: string) => {
    setDraggedImageData({ imageId, productId });
    // If the dragged image is not selected, select only it
    if (!selectedImagesRef.current.has(imageId)) {
      setSelectedImages(new Map([[imageId, { imageId, productId }]]));
    }
    e.dataTransfer.effectAllowed = 'move';

    // Create custom drag image
    const dragImage = document.createElement('div');
    dragImage.style.cssText = 'position: absolute; top: -1000px; left: -1000px; width: 80px; height: 80px; border-radius: 8px; overflow: hidden; box-shadow: 0 10px 40px rgba(0,0,0,0.3); border: 2px solid hsl(var(--primary)); transform: rotate(3deg);';
    const img = document.createElement('img');
    img.src = imageUrl;
    img.style.cssText = 'width: 100%; height: 100%; object-fit: cover;';
    dragImage.appendChild(img);
    document.body.appendChild(dragImage);
    e.dataTransfer.setDragImage(dragImage, 40, 40);

    // Clean up after drag starts
    setTimeout(() => {
      document.body.removeChild(dragImage);
    }, 0);
  }, []);

  const handleDragEnd = useCallback(() => {
    setDraggedImageData(null);
    setDropTargetProductId(null);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, productId: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';

    // Read current selection via ref so this callback doesn't need to change
    // identity whenever selectedImages changes.
    const sel = selectedImagesRef.current;
    const drag = draggedImageDataRef.current;
    const hasImageFromOtherProduct = Array.from(sel.values()).some(
      s => s.productId !== productId
    );

    if (hasImageFromOtherProduct || (drag && drag.productId !== productId)) {
      setDropTargetProductId(productId);
    }
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    // Only clear if leaving the card entirely
    const relatedTarget = e.relatedTarget as HTMLElement;
    if (!relatedTarget || !e.currentTarget.contains(relatedTarget)) {
      setDropTargetProductId(null);
    }
  }, []);

  // Stable card-click handler. Empty deps because handleMoveToProduct is itself
  // stable now (see refs block above), and "can move here?" is passed in by
  // the card based on props the card already has access to.
  const handleCardClick = useCallback((productId: string, canMoveHere: boolean) => {
    if (canMoveHere) {
      handleMoveToProduct(productId);
    }
  }, [handleMoveToProduct]);

  const handleDrop = useCallback((e: React.DragEvent, productId: string) => {
    e.preventDefault();

    // Read size from ref so this callback doesn't churn on every click.
    if (selectedImagesRef.current.size > 0) {
      handleMoveToProduct(productId);
    }

    setDropTargetProductId(null);
    setDraggedImageData(null);
  }, [handleMoveToProduct]);

  // Virtualized cell renderer - wrapped in try-catch to prevent crashes
  const Cell = useCallback(({ columnIndex, rowIndex, style }: { columnIndex: number; rowIndex: number; style: React.CSSProperties }) => {
    try {
      // Validate inputs
      if (typeof columnIndex !== 'number' || typeof rowIndex !== 'number') {
        return null;
      }
      
      const index = rowIndex * gridConfig.columnCount + columnIndex;
      const { gap, showCreateDropZone } = gridConfig;
      
      // Early bounds check
      if (index < 0) return null;
      
      // Check if this is the "Create new product" cell
      if (showCreateDropZone && index === filteredProducts.length) {
        return (
          <div
            style={{
              ...style,
              left: Number(style.left) + gap / 2,
              top: Number(style.top) + gap / 2,
              width: Number(style.width) - gap,
              height: Number(style.height) - gap,
            }}
          >
            <div
              className={cn(
                "border-2 border-dashed rounded-lg p-2 bg-card transition-all duration-200 relative h-full flex flex-col items-center justify-center cursor-pointer",
                isCreateNewDropTarget 
                  ? "border-green-500 ring-2 ring-green-500/30 bg-green-500/10 scale-[1.02] shadow-lg" 
                  : "border-muted-foreground/50 hover:border-green-500/50"
              )}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                setIsCreateNewDropTarget(true);
              }}
              onDragLeave={(e) => {
                const relatedTarget = e.relatedTarget as HTMLElement;
                if (!relatedTarget || !e.currentTarget.contains(relatedTarget)) {
                  setIsCreateNewDropTarget(false);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (selectedImages.size > 0) {
                  handleCreateProductFromImages(Array.from(selectedImages.keys()));
                }
                setIsCreateNewDropTarget(false);
                setDraggedImageData(null);
              }}
              onClick={() => {
                if (selectedImages.size > 0) {
                  handleCreateProductFromImages(Array.from(selectedImages.keys()));
                }
              }}
            >
              {isCreateNewDropTarget ? (
                <>
                  <div className="w-10 h-10 rounded-full bg-green-500 flex items-center justify-center mb-2">
                    <Plus className="w-6 h-6 text-white" />
                  </div>
                  <span className="text-sm font-medium text-green-700 dark:text-green-400">Drop to create</span>
                  <span className="text-xs text-green-600 dark:text-green-500">New product</span>
                </>
              ) : (
                <>
                  <div className="w-10 h-10 rounded-full border-2 border-dashed border-muted-foreground/50 flex items-center justify-center mb-2">
                    <Plus className="w-5 h-5 text-muted-foreground" />
                  </div>
                  <span className="text-sm font-medium text-muted-foreground">Create new product</span>
                  <span className="text-xs text-muted-foreground/70">Drop {selectedImages.size} image{selectedImages.size !== 1 ? 's' : ''} here</span>
                </>
              )}
            </div>
          </div>
        );
      }
      
      // Check bounds BEFORE accessing the array
      if (index >= filteredProducts.length) return null;
      
      const product = filteredProducts[index];
      
      // Guard against undefined product (safety check)
      if (!product || !product.id) return null;
      
      const productId = product.id;
      const rawImages = safeProductImages[productId];
      const images = Array.isArray(rawImages) 
        ? rawImages.filter(img => img && img.id).slice().sort((a, b) => (a.position || 0) - (b.position || 0)) 
        : [];
      const hasSelectedImages = Array.from(selectedImages.values()).some(
        s => s && s.productId === productId
      );
      const isDropTarget = dropTargetProductId === productId;
      const canReceive = (selectedImages.size > 0 || draggedImageData) && !hasSelectedImages;
      const justReceived = recentlyReceivedProduct === productId;
      const isProductSelected = safeSelectedProductIds.has(productId);
      
      return (
        <div
          style={{
            ...style,
            left: Number(style.left) + gap / 2,
            top: Number(style.top) + gap / 2,
            width: Number(style.width) - gap,
            height: Number(style.height) - gap,
          }}
        >
          <ProductCard
            product={product}
            productIndex={index}
            images={images}
            isProductSelected={isProductSelected}
            hasSelectedImages={hasSelectedImages}
            isDropTarget={isDropTarget}
            canReceive={canReceive}
            justReceived={justReceived}
            selectedImages={selectedImages}
            recentlyMovedImages={recentlyMovedImages}
            deletingImages={deletingImages}
            onToggleProductSelection={handleToggleProductSelection}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onCardClick={handleCardClick}
            onToggleImageSelection={toggleImageSelection}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onPreview={setPreviewImage}
            onDeleteImage={onDeleteImage}
            onDeleteSingle={handleDeleteSingle}
          />
        </div>
      );
    } catch (error) {
      // Log error but don't crash the grid
      console.error('Error rendering cell:', error);
      return null;
    }
  }, [
    filteredProducts,
    safeProductImages,
    selectedImages,
    dropTargetProductId,
    draggedImageData,
    recentlyMovedImages,
    recentlyReceivedProduct,
    deletingImages,
    safeSelectedProductIds,
    gridConfig,
    isCreateNewDropTarget,
    isMutating,
    handleToggleProductSelection,
    onDeleteImage,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    handleCardClick,
    toggleImageSelection,
    handleDragStart,
    handleDragEnd,
    handleDeleteSingle,
    handleCreateProductFromImages,
  ]);

  // Show error state if something went wrong
  if (hasError) {
    return (
      <div className="fixed inset-0 z-50 bg-background flex flex-col items-center justify-center">
        <div className="text-center p-8">
          <AlertTriangle className="w-12 h-12 text-amber-500 mx-auto mb-4" />
          <h2 className="text-lg font-semibold mb-2">Something went wrong</h2>
          <p className="text-muted-foreground mb-4">Bird's Eye View encountered an error.</p>
          <div className="flex gap-2 justify-center">
            <Button variant="outline" onClick={() => setHasError(false)}>
              Try Again
            </Button>
            <Button variant="default" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <TooltipProvider delayDuration={300}>
    <div className="fixed inset-0 z-50 bg-background flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between p-4 border-b border-border bg-card">
        <div className="flex items-center gap-4 flex-wrap flex-1">
          <h2 className="text-lg font-semibold">Birds Eye View</h2>
          <span className="text-sm text-muted-foreground">
            {filteredProducts.length} products • {totalImages} images
            {filterMode !== 'all' && ` (${filterMode === 'empty' ? 'showing empty' : 'showing with images'})`}
          </span>
          
          {/* Product selection counter and controls */}
          {safeSelectedProductIds.size > 0 && (
            <div className="flex items-center gap-2 px-3 py-1.5 bg-green-500/20 rounded-lg border border-green-500/30">
              <CheckSquare className="w-4 h-4 text-green-600 dark:text-green-400" />
              <span className="text-sm font-medium text-green-700 dark:text-green-300">
                {safeSelectedProductIds.size} product{safeSelectedProductIds.size > 1 ? 's' : ''} selected
              </span>
              {onDeselectAllProducts && (
                <Button variant="ghost" size="sm" className="h-6 px-2 text-xs text-green-700 dark:text-green-300 hover:bg-green-500/20" onClick={handleDeselectAllProducts}>
                  Clear
                </Button>
              )}
            </div>
          )}

          {/* Merge Products button — only offered when the user has actively
              selected products INSIDE Bird's Eye. Selection carried over from
              the home-page grid is kept visible (so users can see which cards
              they were already looking at) but does not imply merge intent. */}
          {hasInternalProductSelection && safeSelectedProductIds.size >= 2 && onCreateNewProduct && (
            <Button
              variant="default"
              size="sm"
              className="h-8 gap-1.5 bg-green-600 hover:bg-green-700 text-white"
              onClick={handleMergeProducts}
              disabled={isMergingProducts || isMutating}
            >
              {isMergingProducts ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Combine className="w-4 h-4" />
              )}
              Merge into 1 Product
            </Button>
          )}
          
          {/* Bulk select dropdown */}
          {onBulkSelectProducts && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="h-8 gap-1.5">
                  <CheckSquare className="w-4 h-4" />
                  Bulk select...
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuLabel>Select products</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {[5, 10, 20, 50, 75, 100].map(count => (
                  <DropdownMenuItem
                    key={count}
                    disabled={allFilteredProducts.length === 0}
                    onClick={() => {
                      const idsToSelect = allFilteredProducts.slice(0, count).map(p => p.id);
                      handleBulkSelectProducts(idsToSelect);
                    }}
                  >
                    Select {count}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={allFilteredProducts.length === 0}
                  onClick={() => handleBulkSelectProducts(allFilteredProducts.map(p => p.id))}
                >
                  Select all ({allFilteredProducts.length})
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          
          {/* Stats badges */}
          <div className="flex items-center gap-2 text-xs">
            {/* Show loading count when paginated */}
            {hasMoreProducts && (
              <span className="px-2 py-1 rounded-full bg-muted text-muted-foreground">
                Showing {filteredProducts.length} of {allFilteredProducts.length}
              </span>
            )}
            <span className="px-2 py-1 rounded-full bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400">
              {productStats.withImages} with images
            </span>
            {productStats.empty > 0 && (
              <span className="px-2 py-1 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400">
                {productStats.empty} empty
              </span>
            )}
          </div>
          
          {/* Search input */}
          <div className="relative flex-shrink-0">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              type="text"
              placeholder="Search products..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-9 h-8 w-48 md:w-64"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          
          {/* Filter dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className="h-8 gap-1.5">
                <Filter className="w-4 h-4" />
                {filterMode === 'all' ? 'All' : filterMode === 'empty' ? 'Empty only' : 'With images'}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>Filter Products</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setFilterMode('all')} className={filterMode === 'all' ? 'bg-accent' : ''}>
                All products ({safeProducts.length})
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setFilterMode('with-images')} className={filterMode === 'with-images' ? 'bg-accent' : ''}>
                With images ({productStats.withImages})
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setFilterMode('empty')} className={filterMode === 'empty' ? 'bg-accent' : ''}>
                Empty groups ({productStats.empty})
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          
          {/* Cleanup empty products button */}
          {productStats.empty > 0 && onDeleteEmptyProducts && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-amber-600 border-amber-300 hover:bg-amber-50 hover:text-amber-700 dark:hover:bg-amber-950"
                  onClick={() => setShowCleanupDialog(true)}
                >
                  <AlertTriangle className="w-4 h-4" />
                  Clean up ({productStats.empty})
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>Delete all empty product groups (no images)</p>
              </TooltipContent>
            </Tooltip>
          )}
          
          {isLoading && (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span className="text-sm">Loading images...</span>
            </div>
          )}
          
          {selectedImages.size > 0 && (
            <div className="flex items-center gap-2 ml-4 px-3 py-1.5 bg-primary/10 rounded-lg border border-primary/20">
              <span className="text-sm font-medium text-primary">
                {selectedImages.size} image(s) selected
              </span>
              <Button variant="ghost" size="sm" onClick={clearSelection}>
                Clear
              </Button>
              {onDeleteImage && (
                <Button 
                  variant="destructive" 
                  size="sm" 
                  onClick={handleDeleteSelected}
                  disabled={deletingImages.size > 0}
                >
                  <Trash2 className="w-4 h-4 mr-1" />
                  Delete
                </Button>
              )}
              {/* CREATE PRODUCT FROM SELECTION BUTTON */}
              {onCreateNewProduct && (
                <Button 
                  variant="default" 
                  size="sm" 
                  disabled={isMutating}
                  onClick={() => {
                    if (!isMutating && selectedImages.size > 0) {
                      handleCreateProductFromImages(Array.from(selectedImages.keys()));
                    }
                  }}
                  className="bg-green-600 hover:bg-green-700 text-white gap-1.5"
                >
                  {isMutating ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Plus className="w-4 h-4" />
                  )}
                  Create product from selection
                </Button>
              )}
              <span className="text-xs text-muted-foreground">
                or drag to a product
              </span>
            </div>
          )}
          
          {lastMove && selectedImages.size === 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleUndo}
              className="ml-4 gap-1.5 text-amber-600 border-amber-300 hover:bg-amber-50 hover:text-amber-700"
            >
              <Undo2 className="w-4 h-4" />
              Undo move ({lastMove.imageIds.length} image{lastMove.imageIds.length > 1 ? 's' : ''})
            </Button>
          )}
        </div>
        <Button variant="ghost" size="icon" onClick={onClose}>
          <X className="h-5 w-5" />
        </Button>
      </div>

      {/* Virtualized Grid of products - dedicated scroll container */}
      <div 
        ref={containerRef} 
        className="flex-1 p-4 overflow-hidden relative"
        style={{ minHeight: 0 }} // Prevents flex item from overflowing
      >
        {/* Loading overlay during mutations to prevent flicker */}
        {isMutating && (
          <div className="absolute inset-0 z-30 bg-background/50 flex items-center justify-center pointer-events-none">
            <div className="flex items-center gap-2 bg-card px-4 py-2 rounded-lg shadow-lg border">
              <Loader2 className="w-5 h-5 animate-spin text-primary" />
              <span className="text-sm font-medium">Updating...</span>
            </div>
          </div>
        )}
        
        {filteredProducts.length === 0 && !isMutating ? (
          <div className="flex flex-col items-center justify-center h-64 text-muted-foreground">
            <p>{searchQuery ? 'No products match your search' : 'No products found'}</p>
            {searchQuery && (
              <Button variant="link" size="sm" onClick={() => setSearchQuery('')}>
                Clear search
              </Button>
            )}
          </div>
        ) : containerSize.width > 0 && containerSize.height > 0 && gridConfig.columnCount > 0 && gridConfig.rowCount >= 0 ? (
          <div className="flex flex-col h-full">
            <div className="flex-1 min-h-0">
              <Grid
                ref={gridRef}
                columnCount={Math.max(1, gridConfig.columnCount)}
                columnWidth={Math.max(50, gridConfig.columnWidth + gridConfig.gap)}
                height={Math.max(100, containerSize.height - (hasMoreProducts ? 80 : 32))}
                rowCount={Math.max(0, gridConfig.rowCount)}
                rowHeight={Math.max(50, gridConfig.rowHeight + gridConfig.gap)}
                width={Math.max(100, containerSize.width)}
                className="scrollbar-visible"
                style={{ scrollBehavior: 'smooth' }}
                overscanRowCount={2}
                overscanColumnCount={1}
                onScroll={({ scrollTop }) => {
                  setShowScrollTop(scrollTop > 300);
                }}
              >
                {Cell}
              </Grid>
            </div>
            
            {/* Load more button */}
            {hasMoreProducts && (
              <div className="flex justify-center py-3 border-t border-border bg-background/80 backdrop-blur-sm">
                <Button
                  variant="outline"
                  onClick={handleLoadMore}
                  disabled={isLoadingMore}
                  className="gap-2"
                >
                  {isLoadingMore ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Loading...
                    </>
                  ) : (
                    <>
                      Load more ({Math.min(ITEMS_PER_PAGE, remainingCount)} of {remainingCount} remaining)
                    </>
                  )}
                </Button>
              </div>
            )}
            
            {/* Scroll to top button */}
            {showScrollTop && (
              <Button
                variant="secondary"
                size="icon"
                className="absolute bottom-6 right-6 z-20 shadow-lg animate-fade-in rounded-full h-10 w-10"
                onClick={() => {
                  gridRef.current?.scrollTo({ scrollTop: 0 });
                }}
              >
                <ArrowUp className="h-5 w-5" />
              </Button>
            )}
          </div>
        ) : (
          <div className="flex items-center justify-center h-32">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        )}
      </div>

      {/* Image Preview Dialog */}
      <Dialog open={!!previewImage} onOpenChange={(open) => !open && setPreviewImage(null)}>
        <DialogContent className="max-w-4xl p-2 bg-background">
          <VisuallyHidden>
            <DialogTitle>Image Preview</DialogTitle>
          </VisuallyHidden>
          {previewImage && (
            <StorageImg
              src={previewImage}
              alt="Preview"
              className="w-full h-auto max-h-[85vh] object-contain rounded"
            />
          )}
        </DialogContent>
      </Dialog>

      {/* Cleanup Confirmation Dialog */}
      <Dialog open={showCleanupDialog} onOpenChange={setShowCleanupDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="w-5 h-5 text-amber-500" />
              Delete Empty Products
            </DialogTitle>
            <DialogDescription>
              This will permanently delete {emptyProductIds.length} product group(s) that have no images assigned.
              This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCleanupDialog(false)} disabled={isDeletingEmpty}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleCleanupEmptyProducts} disabled={isDeletingEmpty}>
              {isDeletingEmpty ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  Deleting...
                </>
              ) : (
                `Delete ${emptyProductIds.length} Empty Product(s)`
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </TooltipProvider>
  );
}
