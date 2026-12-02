import { useMemo, useState } from "react";
import { Search, SlidersHorizontal } from "lucide-react";
import Footer from "../components/Footer.jsx";
import Header from "../components/Header.jsx";
import MenuProductImage from "../components/MenuProductImage.jsx";
import { useMenu } from "../context/MenuContext.jsx";
import { resolveProductFlavors } from "../utils/menuCatalogHelpers.js";

function formatPrice(value) {
  const amount = Number(String(value ?? "").replace(/[^0-9.]/g, ""));
  return `₱${(Number.isFinite(amount) ? amount : 0).toFixed(2)}`;
}

function Menu() {
  const { products = [], loading, menuError, refreshProducts } = useMenu();
  const [searchTerm, setSearchTerm] = useState("");
  const [activeCategory, setActiveCategory] = useState("All items");

  const availableProducts = products.filter((product) => product.available && Number(product.stock) > 0);
  const categories = useMemo(() => ["All items", ...new Set(availableProducts.map((product) => product.category).filter(Boolean))], [availableProducts]);
  const filteredProducts = availableProducts.filter((product) => {
    const matchesCategory = activeCategory === "All items" || product.category === activeCategory;
    const searchable = `${product.name} ${product.description} ${product.category}`.toLowerCase();
    return matchesCategory && searchable.includes(searchTerm.trim().toLowerCase());
  });

  return (
    <div className="amaya-site">
      <Header />
      <main className="amaya-menu-page">
        <section className="amaya-menu-banner">
          <span className="amaya-section-kicker">Fresh from our kitchen</span>
          <h1>Find your new favorite.</h1>
          <p>Explore our drinks and bites, with details and prices for every menu favorite.</p>
          <div className="amaya-menu-search">
            <Search size={18} aria-hidden="true" />
            <label className="sr-only" htmlFor="customer-menu-search">Search the menu</label>
            <input id="customer-menu-search" type="search" value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="Search drinks, snacks, and more" />
            <SlidersHorizontal size={18} aria-hidden="true" />
          </div>
        </section>

        <section className="amaya-menu-content" aria-label="Menu items">
          <div className="amaya-category-row" role="group" aria-label="Filter by category">
            {categories.map((category) => (
              <button type="button" key={category} className={`amaya-category-chip ${activeCategory === category ? "is-active" : ""}`} aria-pressed={activeCategory === category} onClick={() => setActiveCategory(category)}>{category}</button>
            ))}
          </div>

          {menuError && <div className="amaya-menu-error" role="alert">{menuError}<button type="button" onClick={() => refreshProducts?.().catch(() => {})}>Try again</button></div>}
          {loading && products.length === 0 ? <p className="amaya-menu-empty">Loading today&apos;s menu…</p> : null}
          {!loading && filteredProducts.length === 0 && !menuError ? <p className="amaya-menu-empty">No available items match your search.</p> : null}

          <div className="amaya-menu-grid">
            {filteredProducts.map((product) => (
              <article className="amaya-product-card" key={product.id}>
                <div className="amaya-product-photo">
                  {product.featured && <span className="amaya-featured-pill">Popular</span>}
                  <MenuProductImage src={product.image} alt={product.name} className="amaya-product-image" />
                </div>
                <div className="amaya-product-info">
                  <span className="amaya-product-category">{product.category}</span>
                  <h2>{product.name}</h2>
                  <p>{product.description || "Freshly prepared and ready to enjoy."}</p>
                  {resolveProductFlavors(product).length > 0 && (
                    <p className="amaya-product-flavors"><b>Flavors:</b> {resolveProductFlavors(product).join(", ")}</p>
                  )}
                  <div className="amaya-product-bottom">
                    <strong>{formatPrice(product.price)}</strong>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}

export default Menu;
