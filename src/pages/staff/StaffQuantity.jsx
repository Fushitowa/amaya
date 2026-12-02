import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import amayaLogo from "../../assets/images/amayalogo.png";
import staffIcon from "../../assets/images/icon/staff.png";
import MenuProductImage from "../../components/MenuProductImage.jsx";
import { useTheme } from "../../context/ThemeContext.jsx";
import {
  findProductById,
  parseMenuPrice,
  resolveProductAddons,
  resolveProductSizes,
  useMenu,
} from "../../context/MenuContext.jsx";
import {
  buildIngredientStockLines,
  findMatchingSizeOption,
  getCartIngredientUsage,
} from "../../utils/cartStock.js";
import { resolveProductFlavors } from "../../utils/menuCatalogHelpers.js";

import "../../assets/css/staff/staff-quantity.css";
import "../../assets/css/staff/staff-quantity-paper.css";

// Sugar-level presets were removed: drink sweetness is no longer chosen here.
// All size and add-on options come from the Admin catalog.

/**
 * Reusable Quantity & Modifiers Component used both as inline modal and standalone page
 */
export function QuantityModifierContent({
  product,
  order: orderProp,
  editingLineIndex = null,
  onConfirm,
  onCancel,
  orderId = "NEW",
}) {
  const { products = [] } = useMenu() || {};
  const location = useLocation();

  const currentOrderCart = useMemo(
    () => (Array.isArray(orderProp) ? orderProp : location.state?.order || []),
    [orderProp, location.state?.order],
  );

  // When editing, the modal starts from the existing order line (its quantity, size,
  // add-ons and note) instead of a fresh quantity of 1.
  const editingLine = editingLineIndex != null ? currentOrderCart[editingLineIndex] || null : null;
  const isEditing = Boolean(editingLine);

  const [quantity, setQuantity] = useState(() => Math.max(1, Number(editingLine?.quantity) || 1));
  const [stockOpen, setStockOpen] = useState(true);

  // Admin Menu Management owns sizes/add-ons. Resolve the live catalog record
  // by the product's unique id so edits appear without a redeploy.
  const catalogProduct = useMemo(() => {
    if (!product) return null;
    return findProductById(products, product.id) || product;
  }, [product, products]);

  const basePrice = useMemo(() => parseMenuPrice(catalogProduct?.price), [catalogProduct]);
  const sizeOptions = useMemo(() => resolveProductSizes(catalogProduct), [catalogProduct]);
  const addonOptions = useMemo(() => resolveProductAddons(catalogProduct), [catalogProduct]);
  // Flavors share the size's price and recipe. When a product has them, exactly one is always selected
  // (the first one to start), so adding to the order stays a single tap.
  const flavorOptions = useMemo(() => resolveProductFlavors(catalogProduct), [catalogProduct]);
  const [selectedFlavor, setSelectedFlavor] = useState(() => {
    const options = resolveProductFlavors(findProductById(products, product?.id) || product);
    const previous = String(editingLine?.flavor || "").toLowerCase();
    return options.find((flavor) => flavor.toLowerCase() === previous) || options[0] || "";
  });
  // The menu can finish loading or change after the modal opens; never keep a flavor the product lacks.
  const activeFlavor = flavorOptions.length
    ? (flavorOptions.find((flavor) => flavor.toLowerCase() === selectedFlavor.toLowerCase()) || flavorOptions[0])
    : "";

  const [selectedSize, setSelectedSize] = useState(() => {
    if (editingLine?.size) {
      const match = findMatchingSizeOption(sizeOptions, editingLine.size, { fallbackToFirst: true });
      if (match?.label) return match.label;
    }
    return sizeOptions[0]?.label || "Regular";
  });
  const [selectedAddons, setSelectedAddons] = useState(() =>
    Array.isArray(editingLine?.addons) ? [...editingLine.addons] : [],
  );
  const [instructions, setInstructions] = useState(
    () => editingLine?.instructions || editingLine?.notes || "",
  );

  const currentSizeObj = useMemo(() => {
    return findMatchingSizeOption(sizeOptions, selectedSize, { fallbackToFirst: true });
  }, [sizeOptions, selectedSize]);

  // Compute ingredient quantities already committed in the active cart. The line being
  // edited is left out: its servings are what this modal is deciding, so counting them
  // too would make the item look short against its own reservation.
  const cartUsedByIngredientId = useMemo(() => {
    const otherLines = isEditing
      ? currentOrderCart.filter((_, i) => i !== editingLineIndex)
      : currentOrderCart;
    return getCartIngredientUsage(otherLines, products);
  }, [currentOrderCart, editingLineIndex, isEditing, products]);

  const ingredientStockLines = useMemo(
    () =>
      buildIngredientStockLines({
        catalogProduct,
        sizeObj: currentSizeObj,
        selectedAddons,
        addonOptions,
        cartUsedByIngredientId,
        quantity,
      }),
    [addonOptions, cartUsedByIngredientId, catalogProduct, currentSizeObj, quantity, selectedAddons],
  );

  const maxServingsFromIngredients = useMemo(() => {
    if (!ingredientStockLines.length) return Number(catalogProduct?.stock ?? Infinity);
    return ingredientStockLines.reduce((minServings, entry) => {
      if (!entry.configured || !(entry.perServing > 0)) return 0;
      return Math.min(minServings, Math.floor(entry.inventoryQuantity / entry.perServing));
    }, Infinity);
  }, [catalogProduct?.stock, ingredientStockLines]);

  const isMaxStockReached = Number.isFinite(maxServingsFromIngredients)
    ? maxServingsFromIngredients <= 0 || quantity >= maxServingsFromIngredients
    : false;

  useEffect(() => {
    if (Number.isFinite(maxServingsFromIngredients) && maxServingsFromIngredients > 0) {
      if (quantity > maxServingsFromIngredients) {
        const timer = setTimeout(() => {
          setQuantity(maxServingsFromIngredients);
        }, 0);
        return () => clearTimeout(timer);
      }
    }
  }, [maxServingsFromIngredients, quantity]);

  const ingredientShortages = ingredientStockLines.filter((entry) => !entry.configured || entry.availableAfter < 0);
  const canAddToOrder = ingredientShortages.length === 0 && maxServingsFromIngredients >= quantity;
  const hasDepletedOrShortIngredient = ingredientStockLines.some(
    (entry) => !entry.configured || entry.availableAfter <= 0 || Number(entry.inventoryQuantity || 0) <= 0
  );
  const hasIngredientShortage =
    ingredientShortages.length > 0 ||
    hasDepletedOrShortIngredient ||
    (Number.isFinite(maxServingsFromIngredients) && maxServingsFromIngredients <= 0);
  const stockShortCount = ingredientStockLines.filter(
    (entry) => !entry.configured || entry.availableAfter <= 0,
  ).length;

  const sizeAvailability = useMemo(() => {
    const map = new Map();
    sizeOptions.forEach((size) => {
      const lines = buildIngredientStockLines({
        catalogProduct,
        sizeObj: size,
        selectedAddons: [],
        addonOptions,
        cartUsedByIngredientId,
        quantity: 1,
      });
      const maxServings = !lines.length
        ? Number(catalogProduct?.stock ?? Infinity)
        : lines.reduce((minServings, entry) => {
            if (!entry.configured || !(entry.perServing > 0)) return 0;
            return Math.min(minServings, Math.floor(entry.inventoryQuantity / entry.perServing));
          }, Infinity);
      const isAvailable = Number.isFinite(maxServings) ? maxServings > 0 : true;
      map.set(size.label, { maxServings, isAvailable });
    });
    return map;
  }, [addonOptions, cartUsedByIngredientId, catalogProduct, sizeOptions]);

  const formatStock = (value) => Number(value || 0).toFixed(6).replace(/\.?0+$/, "");

  const addonsTotal = useMemo(() => {
    return selectedAddons.reduce((sum, label) => {
      const addon = addonOptions.find((option) => option.label === label);
      return sum + (addon ? addon.price : 0);
    }, 0);
  }, [selectedAddons, addonOptions]);

  const unitTotal = Number(currentSizeObj?.price ?? basePrice) + addonsTotal;
  const grandTotal = unitTotal * quantity;
  const itemName = catalogProduct?.title || catalogProduct?.name;

  const toggleAddon = (label) => {
    setSelectedAddons((prev) =>
      prev.includes(label) ? prev.filter((entry) => entry !== label) : [...prev, label]
    );
  };

  const handleAdd = () => {
    const trimmedNote = instructions.trim() || undefined;
    const itemToAdd = {
      productId: catalogProduct?.id,
      title: itemName,
      image: catalogProduct?.image,
      category: catalogProduct?.category,
      description: catalogProduct?.description,
      price: unitTotal,
      quantity,
      size: selectedSize,
      ...(activeFlavor ? { flavor: activeFlavor } : {}),
      addons: [...selectedAddons],
      instructions: trimmedNote,
      notes: trimmedNote,
      stock: Number.isFinite(maxServingsFromIngredients) ? maxServingsFromIngredients : catalogProduct?.stock,
    };

    onConfirm(itemToAdd);
  };

  return (
    <section className="staff-quantity-workspace">
      {/* Product Overview */}
      <section className="quantity-product-card">
        <div className="qp-head">
          <div className="quantity-product-image-wrap">
            <MenuProductImage
              src={catalogProduct?.image}
              alt={itemName || ""}
              className="quantity-product-image"
              fallbackStyle={{ width: 220, height: 220, borderRadius: 10 }}
            />
          </div>
          <div className="qp-head-text">
            <span className="quantity-product-category">{catalogProduct?.category || "Menu Item"}</span>
            <h2 className="quantity-product-title">{itemName}</h2>
            <div className="quantity-product-meta">
              <span className="price-label">Base price</span>
              <span className="unit-price">₱{basePrice.toFixed(2)}</span>
            </div>
            <p className="quantity-product-description">
              {catalogProduct?.description || "Freshly crafted favorite from Amaya Drinks & Bites."}
            </p>
          </div>
        </div>

        <details
          className={`quantity-stock-panel ${hasIngredientShortage ? "has-shortage" : ""}`}
          aria-live="polite"
          aria-label="Ingredient stock check"
          open={stockOpen || hasIngredientShortage}
          onToggle={(e) => setStockOpen(e.currentTarget.open)}
        >
          <summary className="quantity-stock-heading">
            <strong>Ingredients</strong>
            <span className="quantity-stock-status">
              {stockShortCount > 0 ? `${stockShortCount} short` : "All in stock"}
            </span>
          </summary>
          {ingredientStockLines.length ? (
            <div className="quantity-stock-list">
              {ingredientStockLines.map((entry) => {
                const isDepletedOrShort = !entry.configured || entry.availableAfter <= 0;
                const unitLabel = entry.unit ? ` ${entry.unit}` : "";
                const badgeText = !entry.configured
                  ? "Setup needed"
                  : entry.availableAfter < 0
                  ? "Short"
                  : entry.availableAfter === 0
                  ? `0${unitLabel} left`
                  : `${formatStock(entry.availableAfter)}${unitLabel} left`;

                return (
                  <div className={`quantity-stock-row ${isDepletedOrShort ? "short" : ""}`} key={entry.id || entry.name}>
                    <span><strong>{entry.name}</strong><small>{entry.configured ? `needs ${formatStock(entry.required)} · has ${formatStock(entry.inventoryQuantity)}${unitLabel}` : "recipe link needs setup"}</small></span>
                    <b>{badgeText}</b>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="quantity-stock-empty">No ingredients or tracked add-ons are linked to this item.</p>
          )}
          {ingredientShortages.length > 0 && (
            <p className="quantity-stock-warning" role="alert">Not enough stock for: {ingredientShortages.map((entry) => entry.name).join(", ")}. Reduce the quantity or restock first.</p>
          )}
        </details>
      </section>

      {/* Modifiers & Quantity */}
      <section className="quantity-form-card">
        <div className="quantity-form-header">
          <div>
            <span className="section-kicker">CUSTOMIZE ITEM</span>
            <h2>Modifiers &amp; Quantity</h2>
          </div>
          <span className="order-id">Order #{orderId}</span>
        </div>

        <div className="quantity-form-grid">
          <div className="quantity-form-group">
            <label className="quantity-label">Quantity</label>
            <div className="quantity-stepper">
              <button
                type="button"
                className="quantity-button"
                onClick={() => setQuantity((q) => Math.max(q - 1, 1))}
                aria-label="Decrease quantity"
                disabled={quantity <= 1}
              >
                −
              </button>
              <span className="quantity-value">{quantity}</span>
              <button
                type="button"
                className="quantity-button"
                onClick={() => {
                  if (isMaxStockReached) return;
                  setQuantity((q) => {
                    if (Number.isFinite(maxServingsFromIngredients)) {
                      return maxServingsFromIngredients > 0
                        ? Math.min(q + 1, maxServingsFromIngredients)
                        : q;
                    }
                    return q + 1;
                  });
                }}
                disabled={isMaxStockReached}
                title={isMaxStockReached ? "Maximum available ingredient stock reached" : "Increase quantity"}
                aria-label="Increase quantity"
              >
                +
              </button>
            </div>
          </div>

          {/* One flavor is picked automatically (still shown in the summary and saved on the line). */}
          {flavorOptions.length > 1 && (
            <div className="quantity-form-group" style={{ gridColumn: "1 / -1" }}>
              <label className="quantity-label">Flavor</label>
              <div className="size-options" role="group" aria-label="Flavor">
                {flavorOptions.map((flavor) => {
                  const isSelected = activeFlavor === flavor;
                  return (
                    <button
                      key={flavor}
                      type="button"
                      className={`size-option ${isSelected ? "selected" : ""}`}
                      onClick={() => setSelectedFlavor(flavor)}
                      aria-pressed={isSelected}
                    >
                      <strong>{flavor}</strong>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="quantity-form-group">
            <label className="quantity-label">Serving size</label>
            <div className="size-options">
              {sizeOptions.map((size) => {
                const isSizeOutOfStock = sizeAvailability.get(size.label)?.isAvailable === false;
                return (
                  <button
                    key={size.label}
                    type="button"
                    className={`size-option ${selectedSize === size.label ? "selected" : ""} ${isSizeOutOfStock ? "out-of-stock" : ""}`}
                    onClick={() => setSelectedSize(size.label)}
                    aria-pressed={selectedSize === size.label}
                    title={isSizeOutOfStock ? `${size.label} is currently out of stock` : undefined}
                  >
                    <strong>{size.label}</strong>
                    <span>₱{size.price.toFixed(2)}</span>
                    {isSizeOutOfStock && <span className="size-sold-out-badge">Sold out</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Add-ons - driven entirely by the Admin catalog */}
        {addonOptions.length > 0 && (
          <div className="quantity-addons">
            <label className="quantity-label">Add-ons / Extras</label>
            <div className="addon-options">
              {addonOptions.map((addon) => {
                const isChecked = selectedAddons.includes(addon.label);

                return (
                  <button
                    key={addon.label}
                    type="button"
                    className={`addon-option ${isChecked ? "selected" : ""}`}
                    onClick={() => toggleAddon(addon.label)}
                    aria-pressed={isChecked}
                  >
                    <span className="addon-option-name">{addon.label}</span>
                    <span className="addon-option-price">+₱{addon.price.toFixed(2)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="quantity-note">
          <label className="quantity-label" htmlFor="quantity-kitchen-note">
            Special instructions / kitchen note
          </label>
          <input
            id="quantity-kitchen-note"
            type="text"
            placeholder="e.g. Less ice, extra sauce on the side..."
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </div>

        {/* Order breakdown */}
        <div className="quantity-summary">
          <div className="summary-row">
            <span className="summary-label">Item</span>
            <span className="summary-value">{itemName}</span>
          </div>
          {activeFlavor && (
            <div className="summary-row">
              <span className="summary-label">Flavor</span>
              <span className="summary-value">{activeFlavor}</span>
            </div>
          )}
          <div className="summary-row">
            <span className="summary-label">Selected size</span>
            <span className="summary-value">
              {selectedSize} (₱{Number(currentSizeObj?.price ?? basePrice).toFixed(2)})
            </span>
          </div>
          {selectedAddons.length > 0 && (
            <div className="summary-row">
              <span className="summary-label">Add-ons (+₱{addonsTotal.toFixed(2)})</span>
              <span className="summary-value">{selectedAddons.join(", ")}</span>
            </div>
          )}
          <div className="summary-row">
            <span className="summary-label">Quantity</span>
            <span className="summary-value">{quantity}</span>
          </div>
          <div className="summary-row total-row">
            <span className="summary-label">Total amount</span>
            <span className="summary-total">₱{grandTotal.toFixed(2)}</span>
          </div>
        </div>

        <div className="quantity-actions">
          <button type="button" className="cancel-button" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="confirm-button" onClick={handleAdd} disabled={!canAddToOrder}>
            {canAddToOrder
              ? `${isEditing ? "Update Order" : "Add to Order"} · ₱${grandTotal.toFixed(2)}`
              : "Insufficient stock"}
          </button>
        </div>
      </section>
    </section>
  );
}

/**
 * Staff Quantity Modal: Can be directly mounted inline inside StaffMenu.jsx
 */
export function StaffQuantityModal({ product, order, editingLineIndex = null, onConfirm, onCancel }) {
  if (!product) return null;

  return (
    <div
      className="staff-quantity-modal-backdrop"
      onClick={onCancel}
      role="presentation"
    >
      <div
        className="staff-quantity-modal-sheet"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="staff-quantity-modal-handle" onClick={onCancel} aria-hidden="true">
          <span />
        </div>
        <QuantityModifierContent
          product={product}
          order={order}
          editingLineIndex={editingLineIndex}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      </div>
    </div>
  );
}

/**
 * Default Route Component for /staff/quantity
 */
function StaffQuantity() {
  const { darkMode } = useTheme();
  const location = useLocation();
  const navigate = useNavigate();

  // The product is always supplied by the menu, identified by its catalog id.
  // There is no built-in sample item any more.
  const selectedProduct = location.state?.product || null;

  const handleConfirm = (itemToAdd) => {
    navigate("/staff/menu", {
      state: { itemToAdd },
    });
  };

  const handleCancel = () => {
    navigate("/staff/menu");
  };

  return (
    <div className={`staff-quantity-page ${darkMode ? "dark-mode" : ""}`}>
      <div className="staff-quantity-shell">
        <section className="staff-quantity-top">
          <div className="staff-quantity-brand">
            <img src={amayaLogo} alt="Amaya Logo" className="staff-quantity-logo" />
            <div>
              <span className="staff-quantity-kicker">Amaya</span>
              <span className="staff-quantity-label">Staff POS Modifier</span>
            </div>
          </div>

          <div className="staff-quantity-user">
            <span className="staff-quantity-user-icon">
              <img src={staffIcon} alt="" />
            </span>
            <span className="staff-quantity-user-name">Staff Station #1</span>
          </div>
        </section>

        {selectedProduct ? (
          <QuantityModifierContent
            product={selectedProduct}
            onConfirm={handleConfirm}
            onCancel={handleCancel}
          />
        ) : (
          <section className="quantity-form-card" style={{ textAlign: "center", padding: "48px 24px" }}>
            <h2 style={{ margin: "0 0 8px", fontSize: "19px", color: "#2d1f1a" }}>No item selected</h2>
            <p style={{ margin: "0 0 20px", fontSize: "13.5px", color: "#8a7c73" }}>
              Pick a menu item first, then choose its size and add-ons.
            </p>
            <button type="button" className="confirm-button" onClick={handleCancel}>
              Back to Menu
            </button>
          </section>
        )}
      </div>
    </div>
  );
}

export default StaffQuantity;
