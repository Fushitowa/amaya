import { Link } from "react-router-dom";
import { ArrowRight, Sparkles } from "lucide-react";
import { useMenu } from "../context/MenuContext.jsx";
import MenuProductImage from "./MenuProductImage.jsx";
import amayaFoodIllustration from "../assets/images/amaya-new-bg.png";

function Hero() {
  const { products = [] } = useMenu();
  const available = products.filter((product) => product.available && Number(product.stock) > 0);
  const sceneProducts = [...available.filter((product) => product.featured), ...available]
    .filter((product, index, all) => all.findIndex((item) => item.id === product.id) === index)
    .slice(0, 3);

  return (
    <section className="amaya-hero">
      <div className="amaya-hero-copy">
        <span className="amaya-eyebrow"><Sparkles size={14} /> A little joy in every bite</span>
        <h1>Good Food.<br /><em>Great</em> Moments.</h1>
        <p>Enjoy delicious food, refreshing drinks, and a warm atmosphere made for every moment.</p>
        <div className="amaya-hero-actions">
          <Link to="/menu" className="amaya-button amaya-button-dark">Browse Menu <ArrowRight size={16} /></Link>
        </div>
      </div>

      <div className={`amaya-hero-scene ${sceneProducts.length ? "has-products" : "has-fallback"}`} aria-label="A selection of Amaya menu favorites">
        <div className="amaya-scene-orbit amaya-scene-orbit-one" />
        <div className="amaya-scene-orbit amaya-scene-orbit-two" />
        {sceneProducts.length ? sceneProducts.map((product, index) => (
          <div className={`amaya-scene-product scene-product-${index + 1}`} key={product.id}>
            <MenuProductImage src={product.image} alt={product.name} className="amaya-scene-image" />
            <span>{product.name}</span>
          </div>
        )) : <img className="amaya-scene-fallback" src={amayaFoodIllustration} alt="Illustration of Amaya's drinks, burger, fries, and takoyaki" />}
        <div className="amaya-scene-stamp"><span>AMAYA&apos;S</span><small>DRINKS &amp; BITES</small></div>
      </div>
    </section>
  );
}

export default Hero;
