import { Link } from "react-router-dom";
import { ArrowRight, CupSoda, Heart, Search, Utensils } from "lucide-react";
import Header from "../components/Header.jsx";
import Hero from "../components/Hero.jsx";
import Footer from "../components/Footer.jsx";
import MenuProductImage from "../components/MenuProductImage.jsx";
import { useMenu } from "../context/MenuContext.jsx";

const features = [
  { title: "Delicious Menu", caption: "A variety of tasty choices", Icon: Utensils },
  { title: "Refreshing Drinks", caption: "Cool and satisfying", Icon: CupSoda },
  { title: "Easy to Explore", caption: "Find a new favorite", Icon: Search },
  { title: "Friendly Service", caption: "Always with a smile", Icon: Heart },
];

function formatPrice(value) {
  const amount = Number(String(value ?? "").replace(/[^0-9.]/g, ""));
  return `₱${(Number.isFinite(amount) ? amount : 0).toFixed(2)}`;
}

function Home() {
  const { products = [], loading, menuError, refreshProducts } = useMenu();
  const availableProducts = products.filter((product) => product.available && Number(product.stock) > 0);
  const popularProducts = [...availableProducts.filter((product) => product.featured), ...availableProducts]
    .filter((product, index, all) => all.findIndex((item) => item.id === product.id) === index)
    .slice(0, 4);

  return (
    <div className="amaya-site">
      <Header />
      <main>
        <div className="amaya-home-shell">
          <Hero />
          <section className="amaya-feature-strip" aria-label="Why choose Amaya">
            {features.map(({ title, caption, Icon }) => (
              <article className="amaya-feature" key={title}>
                <span className="amaya-feature-icon"><Icon size={21} strokeWidth={1.8} /></span>
                <span className="amaya-feature-copy"><strong>{title}</strong><small>{caption}</small></span>
              </article>
            ))}
          </section>
        </div>

        <section className="amaya-popular" id="popular-menu">
          <div className="amaya-section-heading">
            <span className="amaya-section-kicker">A taste of Amaya</span>
            <h2>Popular Menu</h2>
            <p>Our bestsellers, made with love.</p>
          </div>
          {menuError && <div className="amaya-menu-error" role="alert">{menuError}<button type="button" onClick={() => refreshProducts?.().catch(() => {})}>Try again</button></div>}
          {loading && products.length === 0 ? <p className="amaya-menu-empty">Loading today&apos;s menu…</p> : null}
          {!loading && popularProducts.length === 0 && !menuError ? <p className="amaya-menu-empty">Menu items will appear here when they&apos;re available to order.</p> : null}
          <div className="amaya-popular-grid">
            {popularProducts.map((product) => (
              <article className="amaya-product-card" key={product.id}>
                <Link className="amaya-product-photo" to="/menu" aria-label={`View ${product.name}`}>
                  <MenuProductImage src={product.image} alt={product.name} className="amaya-product-image" />
                </Link>
                <div className="amaya-product-info">
                  <span className="amaya-product-category">{product.category}</span>
                  <h3>{product.name}</h3>
                  <p>{product.description || "Freshly prepared and ready to enjoy."}</p>
                  <div className="amaya-product-bottom">
                    <strong>{formatPrice(product.price)}</strong>
                  </div>
                </div>
              </article>
            ))}
          </div>
          <Link to="/menu" className="amaya-full-menu-button">View Full Menu <ArrowRight size={16} /></Link>
        </section>
      </main>
      <Footer />
    </div>
  );
}

export default Home;
